//! Quasar: a Stellar account with two keys.
//!
//! The owner's key is ML-DSA-65 (FIPS 204), which is post-quantum, and may do anything. The agent's
//! key is Ed25519 and may only pay services the owner approved, within the limits of each approval.
//!
//! The way the ML-DSA signature is checked follows Stellar's own `ml_dsa_account` example.
#![no_std]

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    symbol_short,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, TryFromVal, Vec,
};

/// FIPS 204 context strings. A signature made for one purpose is worthless for the other.
pub const AS_OWNER: &[u8] = b"quasar: owner signs";
pub const AS_NEW_OWNER: &[u8] = b"quasar: new owner accepts";

const DAY_SECONDS: u64 = 86_400;
pub const DAY_LEDGERS: u32 = 17_280; // a ledger closes about every 5 seconds
/// Every owner call pays the storage rent this far ahead.
const KEEP_LEDGERS: u32 = 30 * DAY_LEDGERS;

pub type OwnerKey = BytesN<1952>;
pub type AgentKey = BytesN<32>;

/// Who authorizes a call, and their signature over the network's authorization payload.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub enum Signature {
    Owner(BytesN<3309>),
    Agent(BytesN<64>),
}

/// Whom the agent pays, and in which token.
#[contracttype]
pub struct Service {
    pub token: Address,
    pub payee: Address,
}

#[contracttype]
pub enum Slot {
    Owner,
    Agent,
    Service(Service),
}

/// What is stored for an approved service: its limits, and what was paid on the last day of payments.
#[contracttype]
struct Approval {
    per_payment: i128,
    per_day: i128,
    until: Option<u64>,
    paid_on: u64,
    paid: i128,
}

/// An approval as it stands right now.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Allowance {
    pub per_payment: i128,
    pub per_day: i128,
    /// Unix time the approval runs out at, if it does.
    pub until: Option<u64>,
    pub left_today: i128,
}

/// Numbered from 101, clear of the error codes of Stellar's token contract, which reach the same caller.
#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq)]
#[repr(u32)]
pub enum Problem {
    NoAgent = 101,
    NotAPayment = 102,
    NotApproved = 103,
    Expired = 104,
    OverPaymentLimit = 105,
    OverDailyLimit = 106,
    BadLimit = 107,
}

impl Approval {
    fn paid_today(&self, env: &Env) -> i128 {
        if self.paid_on == today(env) {
            self.paid
        } else {
            0
        }
    }

    fn expired(&self, env: &Env) -> bool {
        self.until
            .is_some_and(|end| env.ledger().timestamp() >= end)
    }

    fn left_today(&self, env: &Env) -> i128 {
        if self.expired(env) {
            return 0;
        }
        // The owner may have lowered the limit below what is already paid.
        (self.per_day - self.paid_today(env)).max(0)
    }

    /// The approval after paying `amount`, or why that is refused.
    fn after(mut self, env: &Env, amount: i128) -> Result<Self, Problem> {
        if self.expired(env) {
            return Err(Problem::Expired);
        }
        if amount > self.per_payment {
            return Err(Problem::OverPaymentLimit);
        }
        if amount > self.left_today(env) {
            return Err(Problem::OverDailyLimit);
        }
        self.paid = self.paid_today(env) + amount;
        self.paid_on = today(env);
        Ok(self)
    }
}

#[contract]
pub struct Quasar;

#[contractimpl]
impl Quasar {
    pub fn __constructor(env: Env, owner: OwnerKey, agent: Option<AgentKey>) {
        env.storage().instance().set(&Slot::Owner, &owner);
        put_agent(&env, agent);
        pay_rent(&env);
    }

    /// Lets the agent pay `payee` in `token`: at most `per_payment` at a time and `per_day` a UTC day,
    /// until the Unix time `until` if there is one. Approving again changes the limits and keeps the
    /// count of what was paid today.
    pub fn allow(
        env: Env,
        token: Address,
        payee: Address,
        per_payment: i128,
        per_day: i128,
        until: Option<u64>,
    ) -> Result<(), Problem> {
        managed_by_owner(&env);
        let over = until.is_some_and(|end| end <= env.ledger().timestamp());
        if per_payment <= 0 || per_payment > per_day || over {
            return Err(Problem::BadLimit);
        }
        let slot = Slot::Service(Service { token, payee });
        let paid = approval(&env, &slot).map_or(0, |a| a.paid_today(&env));
        let paid_on = today(&env);
        let new = Approval {
            per_payment,
            per_day,
            until,
            paid_on,
            paid,
        };
        env.storage().persistent().set(&slot, &new);
        env.storage()
            .persistent()
            .extend_ttl(&slot, KEEP_LEDGERS, KEEP_LEDGERS);
        Ok(())
    }

    /// Takes an approval away.
    pub fn block(env: Env, token: Address, payee: Address) {
        managed_by_owner(&env);
        env.storage()
            .persistent()
            .remove(&Slot::Service(Service { token, payee }));
    }

    /// Gives the agent another key, or none. The previous one stops working at once.
    pub fn set_agent(env: Env, key: Option<AgentKey>) {
        managed_by_owner(&env);
        put_agent(&env, key);
    }

    /// Hands the account to another owner key. `acceptance` is that key's signature over this
    /// account's address, so a key nobody holds cannot be installed by mistake.
    pub fn set_owner(env: Env, key: OwnerKey, acceptance: BytesN<3309>) {
        managed_by_owner(&env);
        let account = env.current_contract_address().to_xdr(&env);
        let purpose = Bytes::from_slice(&env, AS_NEW_OWNER);
        env.crypto()
            .ml_dsa_65_verify(&key, &account, &acceptance, &purpose);
        env.storage().instance().set(&Slot::Owner, &key);
    }

    pub fn owner(env: Env) -> OwnerKey {
        env.storage().instance().get(&Slot::Owner).unwrap()
    }

    pub fn agent(env: Env) -> Option<AgentKey> {
        env.storage().instance().get(&Slot::Agent)
    }

    pub fn allowance(env: Env, token: Address, payee: Address) -> Option<Allowance> {
        let a = approval(&env, &Slot::Service(Service { token, payee }))?;
        let left_today = a.left_today(&env);
        Some(Allowance {
            per_payment: a.per_payment,
            per_day: a.per_day,
            until: a.until,
            left_today,
        })
    }
}

#[contractimpl]
impl CustomAccountInterface for Quasar {
    type Signature = Signature;
    type Error = Problem;

    /// The network calls this whenever a transaction needs the account's authorization. `calls` is
    /// everything that is being authorized. A wrong signature traps.
    fn __check_auth(
        env: Env,
        payload: Hash<32>,
        signature: Signature,
        calls: Vec<Context>,
    ) -> Result<(), Problem> {
        let payload = Bytes::from(payload);
        match signature {
            Signature::Owner(signature) => {
                let purpose = Bytes::from_slice(&env, AS_OWNER);
                env.crypto().ml_dsa_65_verify(
                    &Self::owner(env.clone()),
                    &payload,
                    &signature,
                    &purpose,
                );
            }
            Signature::Agent(signature) => {
                let key = Self::agent(env.clone()).ok_or(Problem::NoAgent)?;
                env.crypto().ed25519_verify(&key, &payload, &signature);
                for call in calls {
                    let (service, amount) = as_payment(&env, call).ok_or(Problem::NotAPayment)?;
                    count(&env, Slot::Service(service), amount)?;
                }
            }
        }
        Ok(())
    }
}

/// Reads a call as `token.transfer(this account, payee, amount)`. Anything else is not a payment.
fn as_payment(env: &Env, call: Context) -> Option<(Service, i128)> {
    let Context::Contract(call) = call else {
        return None;
    };
    if call.fn_name != symbol_short!("transfer") || call.args.len() != 3 {
        return None;
    }
    let from = Address::try_from_val(env, &call.args.get(0)?).ok()?;
    let payee = Address::try_from_val(env, &call.args.get(1)?).ok()?;
    let amount = i128::try_from_val(env, &call.args.get(2)?).ok()?;
    let ours = from == env.current_contract_address();
    (ours && amount > 0).then_some((
        Service {
            token: call.contract,
            payee,
        },
        amount,
    ))
}

/// Counts an agent's payment. It pays no rent and emits no event: stock x402 facilitators refuse
/// payments that cost much more than a transfer or do anything besides it.
fn count(env: &Env, slot: Slot, amount: i128) -> Result<(), Problem> {
    let paid = approval(env, &slot)
        .ok_or(Problem::NotApproved)?
        .after(env, amount)?;
    env.storage().persistent().set(&slot, &paid);
    Ok(())
}

fn approval(env: &Env, slot: &Slot) -> Option<Approval> {
    env.storage().persistent().get(slot)
}

fn put_agent(env: &Env, key: Option<AgentKey>) {
    match key {
        Some(key) => env.storage().instance().set(&Slot::Agent, &key),
        None => env.storage().instance().remove(&Slot::Agent),
    }
}

/// Lets only the account itself through. The agent never gets here: it signs payments only.
fn managed_by_owner(env: &Env) {
    env.current_contract_address().require_auth();
    pay_rent(env);
}

fn pay_rent(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(KEEP_LEDGERS, KEEP_LEDGERS);
}

fn today(env: &Env) -> u64 {
    env.ledger().timestamp() / DAY_SECONDS
}

#[cfg(test)]
mod test;
