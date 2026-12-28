# On testnet

[Back to the README](../README.md)

`npm run verify` looks up the recorded run on Stellar's public ledger: every payment, every refusal, and which key signed it. It
needs no key and sends nothing. The run is in [`evidence/run.json`](../evidence/run.json), and its account is
[`CBLDKL...HRX7`](https://stellar.expert/explorer/testnet/contract/CBLDKLDF4C4NE2ZEOSHPABF5EEQ4CHEDLO6FKGPYNFI5S3II5MWWHRX7).

| What happened | Network fee, XLM |
|---|---|
| [Owner approves the service: 1.5 XLM a day, 0.5 a payment, for 30 days](https://stellar.expert/explorer/testnet/tx/9081413cab0037751d4104eb6c07ede41f12abab2d95691ccbd61896624e11f1) | 0.0181 |
| [Owner approves another address for 25 seconds](https://stellar.expert/explorer/testnet/tx/97a250170ba907b445f2342afb4857034b555640ee9cb36f6ba02c75d1f68c28) | 0.0181 |
| [Agent is killed after paying. Started again, it gets the page for the same payment](https://stellar.expert/explorer/testnet/tx/865e03ba9919aecd371063031aed2fc9504a6c1044fa2b5655a5d21d9dcb37ba) | 0.0012 |
| [Agent is killed after paying a service that cannot give the page again. Started again, it is told so and pays nothing](https://stellar.expert/explorer/testnet/tx/6b2672f2b5945be4c72a4aa017500164b77d33c1892deea1ba5b9c48b340ce59) | 0.0012 |
| [Agent pays over x402](https://stellar.expert/explorer/testnet/tx/0e68db8a1d3155bcaf02f86dcf91103b68fa4ecb048ff28f3ef0ef1e26367ae9) | 0.0012 |
| [Agent pays, the connection breaks, and the page comes for the same payment](https://stellar.expert/explorer/testnet/tx/de346a1e207f3dd96a35436ae580019906c14b30615e38bea422bc73bd51186c) | 0.0012 |
| [Agent key pays the service all that is left today](https://stellar.expert/explorer/testnet/tx/2eed5735a9712645bf0ec00618fd4ce4596d1a5874f7fc416250d2ddcbfd05c0) | 0.0012 |
| [Owner replaces the agent key](https://stellar.expert/explorer/testnet/tx/23ed57434ea877f4d093c3a28beb0c5fdaf88bdb9eb952dc3ee7a3232a27b43b) | 0.0019 |
| [Owner pays over x402 with ML-DSA](https://stellar.expert/explorer/testnet/tx/9da334f80eca4a1da125bf0bfd01db5e43b140b253773cbf9b3f8ba51d5f71ba) | 0.0018 |
| [Owner replaces the owner key](https://stellar.expert/explorer/testnet/tx/89baf780614cc8651b9543e840a114d1dafb64a5fd5b0a72c1ff75762ee397ba) | 0.0042 |
| [Owner sends 10 XLM out with the new key](https://stellar.expert/explorer/testnet/tx/fcf9cf797e1f425f1a9b5b2b5fc8b001ac531f41bbc7141af6584d95c8f5d923) | 0.0018 |

## The same crash without Quasar

In the same run [an ordinary account](https://stellar.expert/explorer/testnet/account/GBLAIYMA4WMQQDGX56XCMTJ2OMIJVIIX3SF4CP4USFFYIQ4ZH6PCGZ3W) with the official x402 client [paid](https://stellar.expert/explorer/testnet/tx/853d44412a6d32e32f5cb6737b39c4f586f080ec1e5d46639e70ce1f7cb4ebc2) and, started again,
[paid once more](https://stellar.expert/explorer/testnet/tx/bb1c395a7e7117f276f63f00b9cea93770477babaa7aa793988b1ec2db3f496c). [Another one](https://stellar.expert/explorer/testnet/account/GAUZYUKDYDIHM5GTJ7MLT7K4LCNTGRLYZY2P7UMOOM6L2VTVU7NDBYOM) with the same client and Quasar's [memory of payments](use.md#only-the-memory)
was killed at the same moment, and got the page for [its one payment](https://stellar.expert/explorer/testnet/tx/03a271940de3ca472022b9fbefb952dd0de59babda02b1fb272faf7ae211131a).

As it comes, the official client pays in dollars only. The price in the demo is in XLM, so its spend controls are switched off
there.

## A hundred crashes

What a crash costs depends on when it comes. So `npm run crashes 100` kills a program at 100 moments, spread evenly over the first
nine seconds of a purchase, and starts it again until it has the page. Every crash gets a page of its own, and the shop writes down
what it was paid for it. On 27 December 2026 this gave:

| Buyer | Pages paid for twice | Payments for the 100 pages | All its payments |
|---|---|---|---|
| The official x402 client with an ordinary account | 74 | 174 | [179](https://stellar.expert/explorer/testnet/account/GABHDIICOCFWPT7ATSHALDDRJ7OUMGEK5SXXQRTBWV53LIXWIMO2DE6F) |
| Quasar | 0 | 100 | [143](https://stellar.expert/explorer/testnet/contract/CCUTWR2QK5FRF7UTDPIGEGQT3764CNZ63NHXUBWLXDIC775CYNDEPXZG) |

The last number is larger because some purchases were over before their moment came. Those are no crashes: five with the official
client, 43 with Quasar. With 0.1 XLM for a page, the accounts have 9,982.1 of 10,000 XLM and 85.7 of 100 XLM left. Each crash with
its moment and its transactions is in [`evidence/crashes.json`](../evidence/crashes.json).

In the first two seconds, 22 of the crashes, the official client paid for nothing twice either: a program has to start, learn the
price and sign before it can pay. The shop is ours. It supports payment identifiers, and settles with the official facilitator
code on the same computer, so that nobody else had to wait at x402.org.

## Fifty purchases

An agent waits for a page as long as the tool `paid_fetch` of Quasar's MCP server takes to answer. For 50 purchases on testnet on
27 December 2026 that was 3.4 to 8.9 seconds. 38 of them took more than five, and half of them more than 6.1. The shop was the same
as above. The times and the transactions are in [`evidence/waits.json`](../evidence/waits.json).

## Refused by the contract

Quasar simulates every payment first and does not send one that would be refused. A thief would send it anyway. So the demo does
too, and the ledger shows each attempt as failed:

| Attempt | Answer |
|---|---|
| [Agent pays a service that was not approved](https://stellar.expert/explorer/testnet/tx/fe746b6044728a327f2eec94428a5a0230234bcec959d4d0f8e97b5a16a8ba73) | `NotApproved` |
| [Agent key pays the same a second time at the same moment](https://stellar.expert/explorer/testnet/tx/18fea04a79112890de60b10d04220e6dad64d38413155b149f05c5d7046e3413) | `OverDailyLimit` |
| [Agent pays above the daily limit](https://stellar.expert/explorer/testnet/tx/1ddfd6915838f6ba926c0cfb2f75fdcc2c0304a7fbe82b775da1cd50d7982897) | `OverDailyLimit` |
| [Agent key pays more than one payment may be](https://stellar.expert/explorer/testnet/tx/11f910114a2f34b9a9db9dd1521eed189bb5dd448e00947189f7111d4782cf62) | `OverPaymentLimit` |
| [Agent key sends money to a stranger](https://stellar.expert/explorer/testnet/tx/6cd86d14cdfdb189b5b98a3c462514380a99bd5fb3f5242481ca2cac20f74844) | `NotApproved` |
| [Agent key raises its own limit](https://stellar.expert/explorer/testnet/tx/8e4142bad5fb18c2e60cb1a39ec65a546a075e7ce815f69ca45295b60a5bdb9b) | `NotAPayment` |
| [Agent key replaces itself](https://stellar.expert/explorer/testnet/tx/ae754388b6d07c2e6dc422da79ae2f6803ebe1ae898599ada2e569009e400d9e) | `NotAPayment` |
| [Agent key pays after the approval has run out](https://stellar.expert/explorer/testnet/tx/f92bb5df70c163f19e549e485f193753ff04f6d8f9d0c45a44bbf58876a71679) | `Expired` |
| [Replaced agent key pays](https://stellar.expert/explorer/testnet/tx/b75174eeef04417227283393e3b4aa19454f9d81c155aac571bda4209c09e604) | `BadSignature` |
| [Replaced owner key pays](https://stellar.expert/explorer/testnet/tx/ef905df55c551e4fb0ae432a0dee0c82acd205fa8e5b727dadf23290bc768975) | `BadSignature` |

## Other payments

Except for Token Scout, the sellers are ours.

| What was tried | Paid |
|---|---|
| At [Token Scout](https://github.com/roman-yatsemirskyi/stellar-token-scout), a shop of others without payment identifiers, on Linux: the agent is killed as soon as the money has left. Started again, it gets the page | [1 XLM](https://stellar.expert/explorer/testnet/tx/bac790b36312fdc53a3c6a6eaa1cc2521ed1072cee0860ad3086e4c7f8585ab6) |
| An ordinary purchase at the same shop | [1 XLM](https://stellar.expert/explorer/testnet/tx/eddcc352f3cd62a22bb8d3c4712b9ff457d3312b7dd179750d9f9fae184dce8c) |
| At a seller that we built after the documentation of payment identifiers: the agent is killed after paying, and its next call gets the page | [0.25 XLM](https://stellar.expert/explorer/testnet/tx/577ead3ced888edfa9f0c3879425be99f9271cc509907c0988ca4f18c84104a1) |
| OpenAI's Agents SDK for Python stops waiting after five seconds, at a seller without payment identifiers. Its second call gets the page | [0.1 XLM](https://stellar.expert/explorer/testnet/tx/9fa567a681be675b4f72b73a3e4ffd36c40f5b21b851a8b1e37d4d73ea061f5b) |
| The whole round with the official MCP client for TypeScript, 1.32.3: refused, asked the owner, was approved and paid | [0.1 XLM](https://stellar.expert/explorer/testnet/tx/471045a22e309c1f15b26ec9a1a79866848583725e3153efb1d1438be43709d7) |
| A payment in a token other than XLM, one that we issued to try it | [0.25 QTEST](https://stellar.expert/explorer/testnet/tx/c0c8b21d802388ed4a9e45b159dc4125d868b5ab97324bae91d6f6f2eee38e15) |
