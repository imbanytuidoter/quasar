extern crate std;

use ed25519_dalek::{Signer, SigningKey};
use ml_dsa::{ExpandedSigningKey, MlDsa65};
use soroban_sdk::{
    auth::{Context, ContractContext, ContractExecutable, CreateContractHostFnContext},
    testutils::{storage::Persistent, Address as _, Events, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{self, Limits, ScErrorCode, ScErrorType, ScVal, WriteXdr},
    Address, Bytes, BytesN, Env, Error, IntoVal, MuxedAddress, String, Symbol, TryFromVal, Val,
    Vec,
};

use crate::{Allowance, Problem, Quasar, QuasarArgs, QuasarClient, Service, Signature, Slot};
use crate::{AS_NEW_OWNER, AS_OWNER, DAY_LEDGERS};

const NOON: u64 = 1_798_113_600; // 2026-12-24 12:00 UTC
const HOUR: u64 = 3_600;

type Answer = Result<(), Error>;

fn owner_key(seed: u8) -> ExpandedSigningKey<MlDsa65> {
    ExpandedSigningKey::from_seed(&[seed; 32].into())
}

fn agent_key(seed: u8) -> SigningKey {
    SigningKey::from_bytes(&[seed; 32])
}

fn refused(problem: Problem) -> Answer {
    Err(Error::from_contract_error(problem as u32))
}

fn bad_signature() -> Answer {
    Err(Error::from_type_and_code(
        ScErrorType::Crypto,
        ScErrorCode::InvalidInput,
    ))
}

/// An account with owner key 1 and agent key 2, at noon, next to a token and a shop.
struct World {
    env: Env,
    account: Address,
    token: Address,
    shop: Address,
}

impl World {
    fn new() -> Self {
        let env = Env::default();
        env.ledger().set_timestamp(NOON);
        let agent = BytesN::from_array(&env, agent_key(2).verifying_key().as_bytes());
        let account = env.register(
            Quasar,
            QuasarArgs::__constructor(&public(&env, 1), &Some(agent)),
        );
        let token = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        let shop = Address::generate(&env);
        World {
            env,
            account,
            token,
            shop,
        }
    }

    /// The same, with the shop approved: at most 40 a payment and 100 a day.
    fn with_shop() -> Self {
        let w = Self::new();
        w.allow(40, 100, None);
        w
    }

    fn quasar(&self) -> QuasarClient<'_> {
        QuasarClient::new(&self.env, &self.account)
    }

    fn allow(&self, per_payment: i128, per_day: i128, until: Option<u64>) {
        self.env.mock_all_auths();
        self.quasar()
            .allow(&self.token, &self.shop, &per_payment, &per_day, &until);
    }

    fn left_today(&self) -> i128 {
        self.quasar()
            .allowance(&self.token, &self.shop)
            .unwrap()
            .left_today
    }

    fn by_owner(&self, seed: u8, context: &[u8], message: &[u8]) -> Signature {
        let signature = owner_key(seed)
            .sign_deterministic(message, context)
            .unwrap();
        Signature::Owner(BytesN::from_array(&self.env, &signature.encode().into()))
    }

    fn by_agent(&self, seed: u8, message: &[u8]) -> Signature {
        Signature::Agent(BytesN::from_array(
            &self.env,
            &agent_key(seed).sign(message).to_bytes(),
        ))
    }

    /// Asks the account to authorize `calls`, the way the network does.
    fn ask(&self, sign: impl Fn(&[u8]) -> Signature, calls: Vec<Context>) -> Answer {
        let payload = [7; 32];
        self.env
            .try_invoke_contract_check_auth::<Error>(
                &self.account,
                &BytesN::from_array(&self.env, &payload),
                sign(&payload).into_val(&self.env),
                &calls,
            )
            .map_err(|e| e.unwrap())
    }

    fn agent_asks(&self, calls: Vec<Context>) -> Answer {
        self.ask(|m| self.by_agent(2, m), calls)
    }

    fn agent_pays(&self, amount: i128) -> Answer {
        self.agent_asks(vec![&self.env, self.payment(&self.shop, amount)])
    }

    fn payment(&self, to: &Address, amount: i128) -> Context {
        self.call(
            &self.token,
            "transfer",
            (self.account.clone(), to.clone(), amount).into_val(&self.env),
        )
    }

    fn call(&self, contract: &Address, name: &str, args: Vec<Val>) -> Context {
        Context::Contract(ContractContext {
            contract: contract.clone(),
            fn_name: Symbol::new(&self.env, name),
            args,
        })
    }

    fn at(&self, timestamp: u64) {
        self.env.ledger().set_timestamp(timestamp);
    }
}

fn public(env: &Env, seed: u8) -> BytesN<1952> {
    BytesN::from_array(env, &owner_key(seed).verifying_key().encode().into())
}

// The owner

#[test]
fn owner_may_do_anything() {
    let w = World::new();
    let anyone = Address::generate(&w.env);
    let calls = vec![
        &w.env,
        w.payment(&anyone, i128::MAX),
        w.call(&w.account, "set_agent", vec![&w.env]),
        w.call(&anyone, "whatever", vec![&w.env]),
    ];
    assert_eq!(w.ask(|m| w.by_owner(1, AS_OWNER, m), calls), Ok(()));
}

#[test]
fn owner_signature_must_be_by_this_key_for_this_payload_and_purpose() {
    let w = World::new();
    let calls = || vec![&w.env, w.payment(&w.shop, 1)];
    assert_eq!(
        w.ask(|m| w.by_owner(3, AS_OWNER, m), calls()),
        bad_signature()
    );
    assert_eq!(
        w.ask(|_| w.by_owner(1, AS_OWNER, &[8; 32]), calls()),
        bad_signature()
    );
    assert_eq!(w.ask(|m| w.by_owner(1, b"", m), calls()), bad_signature());
    assert_eq!(
        w.ask(|m| w.by_owner(1, AS_NEW_OWNER, m), calls()),
        bad_signature()
    );
}

// What the agent may pay

#[test]
fn agent_pays_an_approved_shop() {
    let w = World::with_shop();
    assert_eq!(w.agent_pays(40), Ok(()));
    assert_eq!(w.left_today(), 60);
}

#[test]
fn agent_signature_must_be_by_this_key_for_this_payload() {
    let w = World::with_shop();
    let calls = || vec![&w.env, w.payment(&w.shop, 1)];
    assert_eq!(w.ask(|m| w.by_agent(4, m), calls()), bad_signature());
    assert_eq!(w.ask(|_| w.by_agent(2, &[8; 32]), calls()), bad_signature());
    assert_eq!(w.left_today(), 100);
}

#[test]
fn one_payment_has_its_own_limit() {
    let w = World::with_shop();
    assert_eq!(w.agent_pays(41), refused(Problem::OverPaymentLimit));
    assert_eq!(w.left_today(), 100);
}

#[test]
fn a_day_has_a_limit_too() {
    let w = World::with_shop();
    assert_eq!(w.agent_pays(40), Ok(()));
    assert_eq!(w.agent_pays(40), Ok(()));
    assert_eq!(w.agent_pays(21), refused(Problem::OverDailyLimit));
    assert_eq!(w.agent_pays(20), Ok(()));
    assert_eq!(w.agent_pays(1), refused(Problem::OverDailyLimit));
}

#[test]
fn payments_signed_together_are_counted_together() {
    let w = World::with_shop();
    let three = |n| {
        vec![
            &w.env,
            w.payment(&w.shop, 40),
            w.payment(&w.shop, 40),
            w.payment(&w.shop, n),
        ]
    };
    assert_eq!(w.agent_asks(three(21)), refused(Problem::OverDailyLimit));
    assert_eq!(
        w.left_today(),
        100,
        "a refused bundle leaves nothing counted"
    );
    assert_eq!(w.agent_asks(three(20)), Ok(()));
    assert_eq!(w.left_today(), 0);
}

#[test]
fn the_day_starts_at_midnight_utc() {
    let w = World::with_shop();
    let midnight = NOON + 12 * HOUR;
    for (after, amount) in [(0, 40), (12 * HOUR, 40), (24 * HOUR - 1, 20)] {
        w.at(midnight + after);
        assert_eq!(w.agent_pays(amount), Ok(()));
    }
    assert_eq!(w.agent_pays(1), refused(Problem::OverDailyLimit));
    w.at(midnight + 24 * HOUR);
    assert_eq!(w.left_today(), 100);
    assert_eq!(w.agent_pays(40), Ok(()));
    assert_eq!(w.left_today(), 60);
}

#[test]
fn an_approval_can_run_out() {
    let w = World::new();
    w.allow(40, 100, Some(NOON + HOUR));
    w.at(NOON + HOUR - 1);
    assert_eq!(w.agent_pays(1), Ok(()));
    w.at(NOON + HOUR);
    assert_eq!(w.agent_pays(1), refused(Problem::Expired));
    assert_eq!(w.left_today(), 0);
}

#[test]
fn an_approval_is_for_one_shop_and_one_token() {
    let w = World::with_shop();
    let stranger = Address::generate(&w.env);
    assert_eq!(
        w.agent_asks(vec![&w.env, w.payment(&stranger, 1)]),
        refused(Problem::NotApproved)
    );
    let args = (w.account.clone(), w.shop.clone(), 1_i128).into_val(&w.env);
    let other_token = w.call(&Address::generate(&w.env), "transfer", args);
    assert_eq!(
        w.agent_asks(vec![&w.env, other_token]),
        refused(Problem::NotApproved)
    );
    w.quasar().allow(&w.token, &stranger, &5, &5, &None);
    assert_eq!(w.agent_asks(vec![&w.env, w.payment(&stranger, 5)]), Ok(()));
    assert_eq!(w.left_today(), 100);
}

#[test]
fn a_blocked_shop_gets_nothing() {
    let w = World::with_shop();
    w.quasar().block(&w.token, &w.shop);
    assert_eq!(w.agent_pays(1), refused(Problem::NotApproved));
    assert_eq!(w.quasar().allowance(&w.token, &w.shop), None);
    w.quasar().block(&w.token, &w.shop);
}

#[test]
fn an_amount_is_positive() {
    let w = World::with_shop();
    for amount in [0, -1, i128::MIN] {
        assert_eq!(w.agent_pays(amount), refused(Problem::NotAPayment));
    }
    assert_eq!(w.agent_pays(i128::MAX), refused(Problem::OverPaymentLimit));
}

#[test]
fn agent_signs_payments_and_nothing_else() {
    let w = World::with_shop();
    let (env, me, shop) = (&w.env, &w.account, &w.shop);
    let muxed = MuxedAddress::from(shop.clone());
    let not_payments = [
        w.call(
            &w.token,
            "burn_from",
            (me.clone(), shop.clone(), 1_i128).into_val(env),
        ),
        w.call(
            &w.token,
            "approve",
            (me.clone(), shop.clone(), 1_i128, 9_u32).into_val(env),
        ),
        w.call(
            &w.token,
            "transfer_from",
            (me.clone(), me.clone(), shop.clone(), 1_i128).into_val(env),
        ),
        w.call(
            &w.token,
            "transfer",
            (shop.clone(), shop.clone(), 1_i128).into_val(env),
        ),
        w.call(
            &w.token,
            "transfer",
            (me.clone(), shop.clone()).into_val(env),
        ),
        w.call(
            &w.token,
            "transfer",
            (me.clone(), shop.clone(), 1_i128, 0_u32).into_val(env),
        ),
        w.call(
            &w.token,
            "transfer",
            (me.clone(), shop.clone(), 1_u32).into_val(env),
        ),
        w.call(
            &w.token,
            "transfer",
            (me.clone(), String::from_str(env, "shop"), 1_i128).into_val(env),
        ),
        w.call(&w.token, "transfer", vec![env]),
        w.call(me, "set_agent", vec![env]),
        w.call(me, "allow", vec![env]),
        Context::CreateContractHostFn(CreateContractHostFnContext {
            executable: ContractExecutable::Wasm(BytesN::from_array(env, &[0; 32])),
            salt: BytesN::from_array(env, &[0; 32]),
        }),
    ];
    for call in not_payments {
        // Also when it hides behind a good one.
        assert_eq!(
            w.agent_asks(vec![env, w.payment(shop, 1), call]),
            refused(Problem::NotAPayment)
        );
    }
    // A plain address in its muxed form is still that address.
    let plain = w.call(
        &w.token,
        "transfer",
        (me.clone(), muxed, 1_i128).into_val(env),
    );
    assert_eq!(w.agent_asks(vec![env, plain]), Ok(()));
    assert_eq!(w.left_today(), 99);
}

// Managing the account

#[test]
fn limits_have_to_make_sense() {
    let w = World::with_shop();
    let set = |per_payment, per_day, until| {
        w.quasar()
            .try_allow(&w.token, &w.shop, &per_payment, &per_day, &until)
            .map(|_| ())
            .map_err(|e| e.unwrap())
    };
    for (per_payment, per_day) in [(0, 10), (-1, 10), (11, 10), (0, 0), (1, -1)] {
        assert_eq!(set(per_payment, per_day, None), Err(Problem::BadLimit));
    }
    assert_eq!(set(1, 1, Some(NOON)), Err(Problem::BadLimit));
    assert_eq!(set(1, 1, Some(NOON + 1)), Ok(()));
}

#[test]
fn approving_again_does_not_refill_the_day() {
    let w = World::with_shop();
    assert_eq!(w.agent_pays(40), Ok(()));
    w.allow(50, 60, Some(NOON + HOUR));
    let now = Allowance {
        per_payment: 50,
        per_day: 60,
        until: Some(NOON + HOUR),
        left_today: 20,
    };
    assert_eq!(w.quasar().allowance(&w.token, &w.shop), Some(now));
    w.allow(20, 20, None);
    assert_eq!(w.left_today(), 0);
    assert_eq!(w.agent_pays(1), refused(Problem::OverDailyLimit));
    // What was paid yesterday does not count, also if the owner approves again before the agent pays today.
    w.at(NOON + 24 * HOUR);
    w.allow(30, 30, None);
    assert_eq!(w.left_today(), 30);
    assert_eq!(w.agent_pays(30), Ok(()));
}

#[test]
fn a_new_agent_key_cuts_off_the_old_one() {
    let w = World::with_shop();
    let new = BytesN::from_array(&w.env, agent_key(5).verifying_key().as_bytes());
    w.quasar().set_agent(&Some(new.clone()));
    assert_eq!(w.quasar().agent(), Some(new));
    let calls = || vec![&w.env, w.payment(&w.shop, 1)];
    assert_eq!(w.ask(|m| w.by_agent(2, m), calls()), bad_signature());
    assert_eq!(w.ask(|m| w.by_agent(5, m), calls()), Ok(()));
    w.quasar().set_agent(&None);
    assert_eq!(
        w.ask(|m| w.by_agent(5, m), calls()),
        refused(Problem::NoAgent)
    );
}

/// What a new owner key signs to prove that somebody holds it.
fn acceptance(w: &World, seed: u8, context: &[u8], account: &Address) -> BytesN<3309> {
    let name = ScVal::from(account).to_xdr(Limits::none()).unwrap();
    match w.by_owner(seed, context, &name) {
        Signature::Owner(signature) => signature,
        Signature::Agent(_) => unreachable!(),
    }
}

#[test]
fn a_new_owner_key_cuts_off_the_old_one() {
    let w = World::new();
    w.env.mock_all_auths();
    w.quasar().set_owner(
        &public(&w.env, 6),
        &acceptance(&w, 6, AS_NEW_OWNER, &w.account),
    );
    assert_eq!(w.quasar().owner(), public(&w.env, 6));
    let calls = || vec![&w.env, w.payment(&w.shop, 1)];
    assert_eq!(
        w.ask(|m| w.by_owner(1, AS_OWNER, m), calls()),
        bad_signature()
    );
    assert_eq!(w.ask(|m| w.by_owner(6, AS_OWNER, m), calls()), Ok(()));
}

#[test]
fn an_owner_key_nobody_holds_is_not_installed() {
    let w = World::new();
    w.env.mock_all_auths();
    let elsewhere = Address::generate(&w.env);
    let bad = [
        acceptance(&w, 1, AS_NEW_OWNER, &w.account),
        acceptance(&w, 6, AS_OWNER, &w.account),
        acceptance(&w, 6, AS_NEW_OWNER, &elsewhere),
    ];
    for proof in bad {
        assert!(w
            .quasar()
            .try_set_owner(&public(&w.env, 6), &proof)
            .is_err());
    }
    assert_eq!(w.quasar().owner(), public(&w.env, 1));
}

#[test]
fn only_the_account_manages_itself() {
    let w = World::with_shop();
    w.env.set_auths(&[]);
    let q = w.quasar();
    assert!(q.try_allow(&w.token, &w.shop, &1, &1, &None).is_err());
    assert!(q.try_block(&w.token, &w.shop).is_err());
    assert!(q.try_set_agent(&None).is_err());
    assert!(q
        .try_set_owner(
            &public(&w.env, 6),
            &acceptance(&w, 6, AS_NEW_OWNER, &w.account)
        )
        .is_err());
    assert_eq!(w.left_today(), 100);
    assert!(q.agent().is_some());
}

// Storage rent

#[test]
fn the_owner_pays_rent_and_the_agent_does_not() {
    const MONTH: u32 = 518_400; // ledgers
    let w = World::new();
    let slot = Slot::Service(Service {
        token: w.token.clone(),
        payee: w.shop.clone(),
    });
    let of_account = || {
        use soroban_sdk::testutils::storage::Instance;
        w.env
            .as_contract(&w.account, || w.env.storage().instance().get_ttl())
    };
    let of_approval = || {
        w.env
            .as_contract(&w.account, || w.env.storage().persistent().get_ttl(&slot))
    };
    assert_eq!(of_account(), MONTH);
    w.allow(40, 100, None);
    assert_eq!((of_account(), of_approval()), (MONTH, MONTH));
    w.env
        .ledger()
        .with_mut(|l| l.sequence_number += 2 * DAY_LEDGERS);
    assert_eq!(w.agent_pays(1), Ok(()));
    let left = MONTH - 2 * DAY_LEDGERS;
    assert_eq!((of_account(), of_approval()), (left, left));
    w.allow(40, 100, None);
    assert_eq!((of_account(), of_approval()), (MONTH, MONTH));
}

// The whole way: a real token, a real signature over the network's own payload, nothing mocked

impl World {
    /// Calls the token as an outsider would, with the account's authorization signed by `sign`.
    fn transfer(&self, amount: i128, nonce: i64, sign: impl Fn(&[u8]) -> Signature) -> bool {
        let env = &self.env;
        let address = |a: &Address| xdr::ScAddress::from(a);
        let invocation = xdr::SorobanAuthorizedInvocation {
            function: xdr::SorobanAuthorizedFunction::ContractFn(xdr::InvokeContractArgs {
                contract_address: address(&self.token),
                function_name: "transfer".try_into().unwrap(),
                args: std::vec![
                    ScVal::Address(address(&self.account)),
                    ScVal::Address(address(&self.shop)),
                    ScVal::from(amount),
                ]
                .try_into()
                .unwrap(),
            }),
            sub_invocations: Default::default(),
        };
        let signature_expiration_ledger = env.ledger().sequence() + 10;
        let preimage =
            xdr::HashIdPreimage::SorobanAuthorization(xdr::HashIdPreimageSorobanAuthorization {
                network_id: xdr::Hash(env.ledger().network_id().to_array()),
                nonce,
                signature_expiration_ledger,
                invocation: invocation.clone(),
            });
        let preimage = Bytes::from_slice(env, &preimage.to_xdr(Limits::none()).unwrap());
        let payload = env.crypto().sha256(&preimage).to_array();
        let signature: Val = sign(&payload).into_val(env);
        env.set_auths(&[xdr::SorobanAuthorizationEntry {
            credentials: xdr::SorobanCredentials::Address(xdr::SorobanAddressCredentials {
                address: address(&self.account),
                nonce,
                signature_expiration_ledger,
                signature: ScVal::try_from_val(env, &signature).unwrap(),
            }),
            root_invocation: invocation,
        }]);
        TokenClient::new(env, &self.token)
            .try_transfer(&self.account, &self.shop, &amount)
            .is_ok()
    }
}

#[test]
fn money_moves_only_as_the_rules_say() {
    let w = World::with_shop();
    StellarAssetClient::new(&w.env, &w.token).mint(&w.account, &1_000);
    let shop_has = || TokenClient::new(&w.env, &w.token).balance(&w.shop);

    assert!(w.transfer(40, 1, |m| w.by_agent(2, m)));
    assert_eq!(shop_has(), 40);
    assert!(
        !w.transfer(40, 1, |m| w.by_agent(2, m)),
        "the same authorization works once"
    );
    assert!(!w.transfer(41, 2, |m| w.by_agent(2, m)));
    assert!(!w.transfer(1, 3, |m| w.by_agent(4, m)));
    assert_eq!(shop_has(), 40);
    assert!(w.transfer(500, 4, |m| w.by_owner(1, AS_OWNER, m)));
    assert_eq!(shop_has(), 540);
    assert_eq!(w.left_today(), 60, "what the owner pays is not counted");
}

// Stock x402 facilitators refuse a payment with any event besides the token's own.
#[test]
fn a_payment_emits_the_token_event_only() {
    let w = World::with_shop();
    StellarAssetClient::new(&w.env, &w.token).mint(&w.account, &1_000);
    assert!(w.transfer(40, 1, |m| w.by_agent(2, m)));
    let events = w.env.events().all();
    assert_eq!(events.events().len(), 1);
    assert_eq!(events.filter_by_contract(&w.token).events().len(), 1);
}
