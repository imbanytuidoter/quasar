# Why, and what others do

[Back to the README](../README.md)

## What others have measured

- **The answer is lost, and the next try pays again.** Two tests cut the connection to sellers on Base after two seconds, and then
  bought the same again on purpose. In [the first](https://github.com/x402-foundation/x402/issues/4367#issuecomment-8014010993)
  three calls were cut off before the answer, and two of them were charged twice. In
  [the second](https://github.com/x402-foundation/x402/issues/4367#issuecomment-7144909920), with the official x402 client, it was
  both of two. For now only the buyer's side can prevent that, [says](https://github.com/x402-foundation/x402/issues/4367) the
  author of the first: it has to store what it has signed before sending it, and not sign again. Their
  [client](https://www.npmjs.com/package/@paidfor/x402-safe-fetch) does so, and Quasar does it too.
- **The money goes for nothing.** Of the 25,011 calls that they paid for in October and November 2026, to 1,036 sellers on Base,
  1,080 were charged and brought no usable answer: 4.3 %. Quasar cannot bring such money back. It keeps the next call from paying
  there again without a word.
- **An agent pays twice.** In [600 simulated runs](https://github.com/frostyhand/pay-twice) with ten models, up to 18 of 100
  bought a page again after an unclear answer, although the first payment had gone through. Mostly the agent knew that and paid
  once more to get the page. Quasar gets it with the first payment if the seller makes that possible, and if not, says in words
  that one more call would pay again. Unclear answers like those of the study are [a test here](../test/service.test.js).
- **Somebody uses the agent's key.** Coinbase
  [warns](https://docs.cdp.coinbase.com/ai-agents/coinbase-for-agents/wallet-mcp) that every command run as your user can read the
  key of its local agent wallet and sign with it. On Stellar's mainnet 4,446 of the 4,622 x402 payments
  [found so far](https://github.com/Ivylegend/agents-payment-tracker) came from 71 ordinary accounts. 68 of them still exist, and
  in every one a single key can send everything away (counted on 26 December 2026). Quasar's agent key is on your computer too,
  but whoever has it can only pay services you approved, within your limits.
- **An agent lifts its own limit.** Researchers at Cornell Tech and Yale
  [tested](https://arxiv.org/html/2610.35835v4#S2.SS3) Circle's Agent Wallets. Planted e-mails got seven of ten models to remove
  the spending cap at least once in 50 tries, because the code that confirms such a change also came by e-mail. Circle has since
  added a warning to its documentation. Here only your key changes a limit, and it is locked with a password that the agent does
  not have.

## What there is on Stellar

Stellar's own [guide to paying APIs](https://developers.stellar.org/docs/tools/cli/agent-cli/guides/pay-for-apis-x402), read on 27
December 2026, says: "There is no policy layer for x402 on Stellar today." What bounds an agent there, it goes on, is the balance
of its account, or an allowance. Several projects have limits in contracts all the same, [see below](#limits-for-an-agent).
The agent wallets of [Coinbase](https://docs.cdp.coinbase.com/ai-agents/coinbase-for-agents/wallet-mcp) and
[Circle](https://developers.circle.com/agent-stack/agent-wallets/supported-blockchains) do not list Stellar.

Stellar plans to let every ordinary account add a quantum-resistant key in the first quarter of 2027, and to be ready to retire
Ed25519 by the second, if that is needed. That is [a plan for keys](https://stellar.org/quantum-readiness): a limit for an agent
still takes a contract. The owner's key here is ML-DSA-65, the least that Stellar's engineers recommend there. They also advise to
keep the level changeable. Here a stronger key takes a new account.

## After a crash

The table in the [README](../README.md#what-others-do) has the projects that come closest. These deal with a crash or a lost answer
too, by what they say of themselves, read on 26 and 27 December 2026:

- [Orbit](https://github.com/calpa/orbit) keeps the signed payment on disk, blocks another purchase for that job, and has a
  command to settle it or let it go.
- [Purq](https://github.com/Zireaelst/purq) puts a name that the caller gives into each signature, and its contract refuses the
  same purchase a second time for about a day.
- [Rebound](https://github.com/manasshete/rebound), a prototype, starts its worker again and fetches the paid result from its own
  seller, which keeps it.
- [Eunomia](https://github.com/eunomia-finance/eunomia/tree/main/packages/mcp) writes each purchase of its shop tool to disk
  before it pays, and goes on with it when it is started again. For x402 pages it remembers a signed payment while its program
  runs.
- [Soneso's wallet](https://github.com/Soneso/stellar-agent-wallet) uses your approval up on disk before the payment is sent, so a
  crash does not lead to a second one.
- An open [proposal](https://github.com/x402-foundation/x402/pull/4094) to the official x402 client would keep a signed payment in
  memory while the program runs and show it again, and on EVM networks also ask the chain whether it went through.

## Why not OpenZeppelin's account

[OpenZeppelin](https://github.com/OpenZeppelin/stellar-contracts/tree/main/packages/accounts) has ready parts for smart accounts
on Stellar: a limit over a period, and since the release candidate of 4 December 2026 a list of allowed payees too. On 26 December
2026 we put its accounts on testnet unchanged and gave the public facilitator at x402.org payments signed with the agent's key of
each:

| OpenZeppelin's account | x402.org | Sent to the network directly |
|---|---|---|
| 0.8.0, no limit for the agent | [Settles them](https://stellar.expert/explorer/testnet/tx/f867726a010feb9f9af18ac06a8dc9a9659300a7ea2dcc24dba8834b67c6c80c), from the second one on | [Goes through](https://stellar.expert/explorer/testnet/tx/74c15a98e6f8c731fa16fa7d0064cf536a1196cf252b20f9d5eda9b37f73aafe) |
| 0.8.0 with `spending_limit` | Refuses them: for a limit over a day it estimates a network fee of 58,336 stroops, and it takes at most 50,000 | [Goes through, for 48,075](https://stellar.expert/explorer/testnet/tx/a3c7115262e74f3ba5097a2b65eb74bf23092aaeffc91fff1eeb1b440d9641a1) |
| 0.9.0-rc.1 with `spending_limit` and `recipient_guard` | Refuses them: an event besides the token's own transfer | [Goes through](https://stellar.expert/explorer/testnet/tx/875967573d5e8e047c59b32d9c16c858a7be3a3794eca9d013164bbd8d3f31e8) |
| 0.9.0-rc.1 with a policy of our own: a payee, a day, a payment, no event | [Settles them](https://stellar.expert/explorer/testnet/tx/25a78a6860458f0934b63b62acf15fee3c96812235e42eb9988758afc906a96a), from the second one on | [Goes through](https://stellar.expert/explorer/testnet/tx/6d8de9d10b04d5e4ff0428fd58c36e7202271e66ff946f7873dbfd7cedd3b6b7) |

The first payment with a new agent key also pays for storage, so its fee is too high for x402.org in each of the four.

So it can be done, with parts of our own:

- **Its own two limits do not get through x402.org yet.** Each publishes an event when it allows a payment, and the facilitator's
  code, 2.35.0 included, takes none besides the token's own transfer. Others have
  [reported](https://github.com/x402-foundation/x402/issues/3764) it, and the fixes
  ([one](https://github.com/x402-foundation/x402/pull/3399), [another](https://github.com/x402-foundation/x402/pull/4796)) are not
  merged. A policy that publishes nothing gets through: that is the last row. We wrote it to find that out, and it is not part of
  Quasar.
- **It ships no check for a post-quantum key.** That is an
  [open request](https://github.com/OpenZeppelin/stellar-contracts/issues/1014). Its accounts take one written by others, as
  payments on testnet in that request show.

Quasar could have been built on it, with such a policy and such a check beside it. We chose one contract of 311 lines that can be
read in one go. What happens after a crash has nothing to do with that choice: the program that has paid must find the payment
again, whichever account it pays from.

## Limits for an agent

From what each of them says about itself, read on 26 December 2026:

| | Who pays an x402 seller on Stellar | Limits for the agent | Runs on |
|---|---|---|---|
| Quasar | The smart account, through the stock facilitator | In its contract: a day, a payment and an end date for each service | Testnet. Your computer, no sign-up |
| [Eunomia](https://github.com/eunomia-finance/eunomia/tree/main/packages/mcp) | For most sellers an ordinary account of the agent, topped up from the treasury | In the treasury's contract: a payment, 24 hours, a month, payees, a session. A top-up counts against them, what has been topped up is outside of them | Mainnet, in beta |
| [Sumback](https://github.com/CenekSanzak/stellar-agent-auth/blob/main/docs/decisions/0012-x402-and-payee-gate.md) | The smart wallet, where the seller's facilitator makes an exception for it | In its contract: a purchase, a day, in total, sellers, an end date | Testnet |
| [Crossmint](https://docs.crossmint.com/wallets/guides/signers/scopes) | Its [guide](https://docs.crossmint.com/agents/payment-flows/x402) pays on Base | [In its contract](https://docs.crossmint.com/agents/how-agents-pay), on Stellar too: a sum per interval, payees, an end date | Mainnet, with an API key of the company. [Post-quantum keys](https://www.crossmint.com/announcement/post-quantum-signers-stellar-moneygram) on Stellar |

[Mooring](https://github.com/berkay1532/mooring) has a card for each agent, a contract with a budget per period, a cap for one
payment, a list of merchants and an end date, on testnet. Soneso's
[Stellar Agent Wallet](https://github.com/Soneso/stellar-agent-wallet), an alpha, pays x402 sellers itself, on testnet and mainnet.
It checks its policy rules on your computer and can hold a payment until you approve it. On testnet it can also set up
OpenZeppelin accounts with caps on chain.

A post-quantum key for the owner beside a limited key for the agent is also the design of
[Stolen Key](https://github.com/VladimirRadev/stolen-key), [Qustody](https://github.com/Arkessiah/qustody) and
[another Quasar](https://github.com/gifarz/quasar) that has nothing to do with this one.
