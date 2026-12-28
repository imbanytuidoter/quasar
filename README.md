<img src="panel/icon.png" width="96" alt="The logo: a swallow in flight">

# Quasar: a wallet for AI agents that remembers what it paid for

**If your AI agent crashes after paying for a page, its next call finds that payment instead of paying again. From a seller that
can recognise a payment it has taken, the agent gets the page too.**

It is a smart account on Stellar with two keys. Yours is post-quantum and can do everything. The agent's can only pay whom you
approved, within limits that the contract keeps.

One crash on Stellar testnet. The page is paid for over [x402](https://www.x402.org), a standard that lets a program pay for a web
request. The buyer's program is killed right after it has paid, and started again.

| Buyer | What it paid for that page |
|---|---|
| An agent with Quasar | [0.25 XLM](https://stellar.expert/explorer/testnet/tx/865e03ba9919aecd371063031aed2fc9504a6c1044fa2b5655a5d21d9dcb37ba), and it got the page |
| The official x402 client with an ordinary account | [0.25 XLM](https://stellar.expert/explorer/testnet/tx/853d44412a6d32e32f5cb6737b39c4f586f080ec1e5d46639e70ce1f7cb4ebc2) and [0.25 XLM](https://stellar.expert/explorer/testnet/tx/bb1c395a7e7117f276f63f00b9cea93770477babaa7aa793988b1ec2db3f496c): twice |
| The same client, with Quasar's memory of payments added | [0.25 XLM](https://stellar.expert/explorer/testnet/tx/03a271940de3ca472022b9fbefb952dd0de59babda02b1fb272faf7ae211131a), and it got the page |
| An agent with Quasar, at a seller that cannot give a page again | [0.25 XLM](https://stellar.expert/explorer/testnet/tx/6b2672f2b5945be4c72a4aa017500164b77d33c1892deea1ba5b9c48b340ce59). It has no page, and is told where the money went |

That is one crash. We then killed both buyers at 100 moments spread evenly over a purchase in our own shop, started them again each
time until the page was there, and counted what each page had cost. **With the official client 74 of 100 pages were paid for twice,
with Quasar none.** [Every payment](docs/testnet.md#a-hundred-crashes) is on the ledger, and `npm run crashes` repeats the test.

The buyer here is a program without an AI model: Quasar's command line, or [a short script](try/ordinary.js) with the official
client. An agent reaches the same code over [MCP](https://modelcontextprotocol.io), the protocol through which Cursor and other
agents use tools.

**[Try it in your browser](https://quasar.imbanytui.xyz/try/)**: kill the agent right after it has paid, and start it again. It is on testnet, with nothing to install. The same page is [on GitHub Pages](https://imbanytuidoter.github.io/quasar/try/) too.

[Video, two and a quarter minutes](https://imbanytuidoter.github.io/quasar/demo.mp4): what an agent loses when it crashes after paying, in numbers and why, what Quasar
does about it, the owner's panel, and a thief with the agent's key, replayed from sessions recorded on testnet.

[How to run it](#how-to-run): after `npm install`, `npm run verify` checks our recorded run against the public ledger in 3 seconds,
and `npm run demo` makes one of your own.

**Who it is for:** developers who leave an agent running by itself, overnight or on a schedule, and let it buy data and API
calls. It can be any agent that speaks MCP, Cursor for example, on their own computer or server. Nobody sits beside it to notice
that it crashed after paying, or that a web page has talked it into something.

## What happens after a crash

Over x402 a page or an API names a price and waits for the money before it answers. When a program dies right after paying, the
money is gone and the page is not there. Started again, it pays again, unless it has written the payment down.

Quasar saves each signed payment to disk before sending it. The next call for the same page from the same computer, with the same
method and body and within 30 hours, asks Stellar's ledger what became of it, and pays nothing until it knows. A signature pays only
once, so Quasar can show the seller the same payment again.

- **A seller that supports [payment identifiers](https://docs.x402.org/extensions/payment-identifier)**, an official extension of
  x402 that puts an ID into each payment, gives the page for it, as long as it keeps that page: an hour in our demo, between five
  minutes and a day by that documentation. [Few sellers support them yet](docs/limits.md#sellers).
- **From any other** the agent gets the transaction, and is told that one more call would pay again. The official client with
  [an ID on disk](docs/how-it-works.md#would-an-identifier-on-disk-do) paid twice there.

Two more cases bring the page whatever the seller supports. Quasar's MCP server, a program that runs beside the agent, finishes a
purchase that nobody waits for:

- **The agent stops waiting.** OpenAI's Agents SDK for Python gives up on a tool after five seconds unless told otherwise, and 38
  of [50 purchases](docs/testnet.md#fifty-purchases) took longer. The same call again got the page for [one payment](https://stellar.expert/explorer/testnet/tx/9fa567a681be675b4f72b73a3e4ffd36c40f5b21b851a8b1e37d4d73ea061f5b).
- **The agent is killed on Linux**, and the system leaves the server running. At
  [Token Scout](https://github.com/roman-yatsemirskyi/stellar-token-scout), a shop of others, an agent was killed as soon as [its 1 XLM](https://stellar.expert/explorer/testnet/tx/bac790b36312fdc53a3c6a6eaa1cc2521ed1072cee0860ad3086e4c7f8585ab6)
  had left. Started again, it got the page. [A test](test/cli.test.js) repeats this without the network. Windows ends the server
  together with the agent.

What others have measured, more of it in [Why, and what others do](docs/why.md):

- On Base two tests, [one](https://github.com/x402-foundation/x402/issues/4367#issuecomment-7144909920) of them with the official client, cut the connection after two seconds and bought again. Four of [five](https://github.com/x402-foundation/x402/issues/4367#issuecomment-8014010993)
  such purchases were paid for twice. For now only the buyer can prevent that, says [the study](https://github.com/x402-foundation/x402/issues/4367): by storing what it
  has signed before sending it. Quasar does that.
- In [600 simulated runs](https://github.com/frostyhand/pay-twice) with ten models, up to 18 of 100 bought a page again after
  an unclear answer, although the first payment had gone through. Mostly the agent knew that, and paid once more to get the page.

## A wallet with two keys

To pay, an agent needs a key to money. An ordinary wallet has one key, and whoever copies it takes everything. Quasar has two:

| Key | Signs with | Can do |
|---|---|---|
| Yours (owner) | ML-DSA-65, a post-quantum standard (FIPS 204) | Everything: pay anyone, approve services, set limits, replace either key |
| The agent's | Ed25519 | Only pay services you approved, within the limits you set for each: a day, a payment, an end date |

The rules are in the account's contract, not in the agent's code. Stellar's own
[guide to paying APIs](https://developers.stellar.org/docs/tools/cli/agent-cli/guides/pay-for-apis-x402), read on 27 December 2026, says that x402 on Stellar has no layer for such rules. An agent
that is hacked or talked into something stays within them, as long as it cannot use your key, so you lock that one with a password.

An agent that meets a page it may not pay asks you, with the price and its reason. You see that in the panel, set the limits, and
it goes on.

![The panel: the agent asks to pay a new page, and below are the approved services with what is left today](docs/panel.jpg)

## How to run

You need Node.js 22.12 or newer. No API keys, no configuration.

```sh
git clone https://github.com/imbanytuidoter/quasar
cd quasar
npm install
npm run demo
```

In two to three minutes the demo opens a fresh account on Stellar testnet, starts a paid service and plays the crash of the
first table, all four rows. Then a connection breaks, a thief with the agent's key tries what the contract must refuse, and both
keys are replaced. The contract refuses ten attempts in all, seven of them the thief's. Every payment, change and refusal is
printed with a link to it.

Unless told otherwise, the official client pays only in dollar tokens. The price here is in XLM, so the demo switches that off.

| Command | What you see | Takes |
|---|---|---|
| `npm run verify` | Checks [our recorded run](docs/testnet.md) against Stellar's public ledger: every payment, every refusal, and which key signed it. It needs no key and sends nothing | 3&nbsp;s |
| `npm run crashes` | Kills the official client and Quasar at ten moments of a purchase and counts what each page has cost. `npm run crashes 100` is the run above | 4&nbsp;min |
| `npm run try` | The crash by hand, in your browser: you kill the agent and start it again, you are its owner, and then a thief who has its key | 2&nbsp;min |
| `npm test` | 533 tests, without the network | 1&nbsp;min |

`npm run try` prints the address of a page on your computer, the same one that is [online](https://quasar.imbanytui.xyz/try/). Quasar, the shop and the facilitator all run in that page. A
facilitator is the service that checks a payment and submits it to the network, and the public one at x402.org does not answer web
pages. There is no AI model in it: the buttons make the calls that one would make. Each payment and each attempt of the thief is a
transaction on testnet, with a link.

![The page to try it on: on the left the agent was killed after paying and got its page with the next call, on the right the owner's panel shows the one payment](docs/try.jpg)

`npm run demo` writes your run to [`evidence/run.json`](evidence/run.json), in place of ours, and then `npm run verify`
is about yours. If x402.org is busy or down, the same official facilitator code settles the payment on your computer, and the
demo says so.

## Use it

Open an account. It comes with 100 test XLM, and you choose a password for your key.

```sh
node quasar init
```

In a second terminal, start a paid page to try it with, and wait until it says Selling.

```sh
node quasar service
```

Let the agent pay that page 1 XLM a day, 0.5 at most in one payment, for 30 days. Pay for it as the agent does, and look at the
panel.

```sh
node quasar allow http://127.0.0.1:8402/fees 1 --max 0.5 --days 30
node quasar pay http://127.0.0.1:8402/fees
node quasar panel
```

**With your own agent.** Any that speaks MCP can use the account. Add this to its MCP settings. **Copy settings** in the panel
gives it with the paths of your computer:

```json
{
  "mcpServers": {
    "quasar": { "command": "node", "args": ["/path/to/quasar/quasar.js", "mcp"] }
  }
}
```

It gets four tools: `paid_fetch` requests a page and pays if it has to, `check_price` pays nothing, `ask_owner` asks you to
approve a page, and `wallet_status` shows the money, the limits and any payment for which there is no page yet.

**With an ordinary Stellar account and the official client** you can have only the memory, as a `fetch` for that client to pay
with. This is the line that changes. [The whole example](docs/use.md#only-the-memory) says how to run it:

```js
import { withMemory } from 'quasar-account/memory';

const pay = wrapFetchWithPayment(withMemory(fetch, { folder: './memory' }), client);
```

[Using it](docs/use.md) has the rest: a `fetch` that pays from the account, the other commands, shops of others to buy from, other
agents, and the files with the keys.

## How a payment works

The service answers 402 with its price and address. Quasar signs a token transfer for exactly that amount, good for a minute at
most, saves it to disk and sends it. The service's facilitator checks it, pays the network fee and submits it. On chain the
account's `__check_auth` verifies the signature, the recipient and every limit: if anything is off, the transaction fails and no
money moves. The seller needs nothing from Quasar, and the public facilitator at x402.org takes these payments as they are.

Each step, each kind of crash, and what keeps this within the rules of a stock facilitator are in
[How it works](docs/how-it-works.md).

## What others do

Payments that survive a crash, limits in a contract and post-quantum keys are in other projects on Stellar too. These come
closest to what Quasar does after a crash, by what they say of themselves, read on 27 December 2026, and for Rail402,
stellar-dime and Leash by their code too:

| | When a page was paid for and did not come |
|---|---|
| **Quasar** | The signed payment is on disk. The same call asks the ledger and pays nothing. From a seller with payment identifiers it gets the page, from any other the transaction, also after its program was killed |
| [Rail402's client](https://www.npmjs.com/package/@rail402.dev/cli): command line, SDK, MCP server | Payments are on disk, and it asks the ledger. A call with the same idempotency key does not pay again: it returns the page if that has come, and says so if it has not |
| [stellar-dime](https://github.com/arasakaxx/stellar-dime), a plugin for the Stellar CLI | The signed payment is on disk. Over x402 the same command does not pay again, and reports that the response is lost. Over payment channels to its own server it gets the response |
| [Leash](https://github.com/rizkyrakhman23/leash), limits in a vault | Shows a seller with payment identifiers the same payment again and gets the page, while its program runs |
| [Nod](https://github.com/grmkris/hack-meridian-2026), a hosted wallet, on mainnet too | Buys on its own server. A call with the same idempotency key gets the same receipt |
| [Encore402](https://github.com/encore402/encore402), for sellers | The seller keeps the answer, and whoever paid can claim it |

Rail402's client and Nod need the key of the first call. Quasar and stellar-dime know the purchase by its address, method and body.
Once these two have said that a page is lost, their next call pays again. With Rail402's client and Nod that takes a new key.

**Why not OpenZeppelin's account?** Quasar could have been built on it. When we [tried](docs/why.md#why-not-openzeppelins-account)
that on testnet, the facilitator at x402.org refused payments under OpenZeppelin's own limits and settled those under a limit
that we wrote. We chose one contract of 311 lines that can be read in one go.

## What is unfinished, and what is ours

- **Testnet only and not audited.** Do not put real money in it. There is no switch for mainnet, on purpose.
- **The demo's paid service is ours.** It runs on your computer and sells live network fee levels. The payments to it are real
  testnet transactions, and in the recorded run x402.org settled every one made over x402.
- **Few sellers support payment identifiers yet**, and without them an agent that goes down together with Quasar gets the
  transaction, not the page.
- **We have paid in XLM and in a test token of our own**, not yet in Circle's USDC.
- **The agent's key is not post-quantum.** Whoever breaks it gets the allowance, not the account.
- **There is no limit for the whole account**, only for each service. The panel shows their sum.

[Everything it cannot do yet](docs/limits.md), and [what was tried on testnet](docs/testnet.md) with a link for each transaction.

Quasar was written during Stellar Hacks: Full Orbit, from 23 December 2026 on. The repository was made at the end, so its history
is short, but the contract has been on testnet as it is
[since 24 December](https://stellar.expert/explorer/testnet/tx/ad1498d015a2256fd3664d4711f32e2e2e03bf1869326926b9e772edd9747548).
A post-quantum key for the owner beside a limited
one for the agent is also the design of [Stolen Key](https://github.com/VladimirRadev/stolen-key) by Vladimir Radev. An early
draft was built on it, and all of that code has been rewritten since, see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Other projects are called Quasar too, [one of them](https://github.com/gifarz/quasar) in this hackathon. They have nothing to do
with this one.

## Tests

`npm test` runs 533 tests without the network. Those of the panel and of the page to try run in a browser without a window,
and are skipped if there is none. `npm run test:contract` runs 22 tests of the contract, with every rule and every refusal, and
needs Rust. [GitHub](https://github.com/imbanytuidoter/quasar/actions/workflows/test.yml) runs all of them and the linter after
each change, on Ubuntu, macOS and Windows, those of the contract on Ubuntu only. One test, which is about file permissions, is
skipped on Windows.

The built contract is in the repository, so Rust is needed only to change it. Built from this source with Stellar CLI 30.1.0 and
Rust 1.98.0 it comes out byte for byte the same, SHA-256 `3e3cd0c3cb952876119c6c5b0ba3fbe63c954220a86ba1d7e142fe3ef75d1f65`,
which is also the code hash of [the account on chain](https://stellar.expert/explorer/testnet/contract/CBLDKLDF4C4NE2ZEOSHPABF5EEQ4CHEDLO6FKGPYNFI5S3II5MWWHRX7).

The demo was run on Windows 11 and on Ubuntu 22.04. Which file does what is in [AGENTS.md](AGENTS.md#where-things-are).

MIT licence, see [LICENSE](LICENSE). The ML-DSA check in the contract follows Stellar's own
[`ml_dsa_account`](https://github.com/stellar/soroban-examples/tree/main/ml_dsa_account) example.
