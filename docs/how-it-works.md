# How it works

[Back to the README](../README.md)

## A payment, step by step

1. The agent requests a page. The service answers 402 with its price and address.
2. Quasar signs a token transfer from the account for exactly that amount, valid for about as long as the service asked,
   between ten seconds and a minute, and no longer than the agent waits for the page. The contract's answer is simulated first,
   so a payment it would refuse is never sent.
3. The signed payment is saved to disk. It stays there until whoever asked has the page.
4. The service passes the payment to its facilitator, which checks it, pays the network fee and submits it.
5. On chain, the account's `__check_auth` verifies the signature, the recipient and every limit of its approval. If anything is
   off, the transaction fails and no money moves.

A service often offers several ways to pay. Quasar takes one in a token that is approved and that the account has, and prefers
one where the money goes only after the page has worked.

## When the page does not come

**The answer is lost on the way.** Quasar looks for the signed payment on the network. When the money has left and the service
supports [payment identifiers](https://docs.x402.org/extensions/payment-identifier), it asks for the page again with the same
payment, which can be taken only once, for up to half a minute. If there is still no page, it reports the transaction, or that the
payment can no longer happen. If the network does not answer either, it says that the payment may have gone through, and that the
same call again finds out. The MCP server spends 50 seconds on one call, and at most a few more on what became of a payment, since
many programs that run agents give up on a tool after a minute.

**The program is stopped, or the network stays silent.** The next call for the same thing starts with the saved payment, and
pays nothing until the network has said what became of it. This holds for 30 hours. After that the payment is forgotten.

**Which call is for the same thing?** One with the same address, method and body. A JSON body of up to 10,000 characters may be
spelled in another way, with other spaces or its keys in another order, as a model that has been started again would do. The
service still gets the body as it was the first time. Anything else is compared byte for byte. The headers are not compared. So if
they matter to a service, or the order of the keys does, the call after a crash can get the page of the call before it.

**The seller gives no page a second time.** Then the call fails, names the transaction, and says that one more call pays again.
A seller that supports payment identifiers may only be out of order for the moment. If it does not even name its price then, the
payment stays on disk, nothing more is paid, and a later call asks for the page again.

**The agent stops waiting.** A purchase takes [three to nine seconds](testnet.md#fifty-purchases), and OpenAI's Agents SDK for
Python, as it comes, gives up on a tool [after five](https://github.com/openai/openai-agents-python/blob/v0.30.0/src/agents/mcp/server.py#L2291). Once the payment
is sent, Quasar's MCP server finishes the purchase even if nobody waits for it, and saves the page beside the payment. The same
call gets it from there and pays nothing, whatever the seller supports. We let that SDK buy a page from a seller without payment
identifiers: its first call ended with an error, the second one got the page, and
[one payment](https://stellar.expert/explorer/testnet/tx/9fa567a681be675b4f72b73a3e4ffd36c40f5b21b851a8b1e37d4d73ea061f5b) is on
the ledger.

**The agent is killed.** On Linux the MCP server goes on without it, as above, and an agent that is started again gets the page. That
is so if the system leaves the server running: a systemd service ends whatever it has started, and a container ends together with its
first program. At
[Token Scout](https://github.com/roman-yatsemirskyi/stellar-token-scout), a shop of others that knows no payment identifiers,
we killed an agent as soon as its
[1 XLM](https://stellar.expert/explorer/testnet/tx/bac790b36312fdc53a3c6a6eaa1cc2521ed1072cee0860ad3086e4c7f8585ab6) had left.
Started again, it got the page for that payment. Windows ends the server together with its agent, and then the saved payment is
what is left. On macOS [a test](../test/cli.test.js) of this passes, but no real agent was killed there.

**The answer of the server is lost.** It cannot tell whether its answer has arrived. So the same call within a minute gets the
same page once more, for nothing. If the money has left and no page came, that is told once more too. Only the call after that
pays.

**Several purchases at once.** x402.org submits everybody's payments from one account, and of two that come at the same moment one
fails. So the purchases of one program go one after another. One whose page does not come holds up the next for twelve seconds
at most. Two programs can still meet there. Then one of them is told that nothing was paid.

## Would an identifier on disk do?

At a seller that supports payment identifiers, yes. The extension leaves it to the buyer to keep the identifier over a crash, and
the official client sends none as it comes. We had a program make one and keep it on disk. From a seller that supports them it got
its page for one payment too. At one that does not it paid
[once](https://stellar.expert/explorer/testnet/tx/7c37ac0f7a5ed66f9979c92b75a740d0c6163f22046333101352885d7dbde9bb) and
[again](https://stellar.expert/explorer/testnet/tx/740bac57363931eb0ea36a94412a8e00b6bdc39cf857b7518281b8538692c45b). Quasar asks
Stellar first whether the money has left, which needs nothing from the seller.

## The memory without the wallet

`withMemory` in [`x402/memory.js`](../x402/memory.js) is the same memory for an ordinary Stellar account and the official x402
client. It wraps the `fetch` that this client pays with, saves each payment before it is sent, and gives it an identifier if the
service knows them. Once a call has ended without the page, the next one for the same thing shows the service the same payment again.
It pays only if the network has said that this one did not go through, or once the caller has been told where the money went. Two
calls at once are two purchases. How to use it is in [Using it](use.md#only-the-memory).

## What makes this work with a stock facilitator

- **The client.** The official client signs the authorization that the network server returns. `x402/scheme.js` writes that
  authorization itself, so a dishonest server cannot change whom you pay, how much or in which token. It also finds the payment
  on the network afterwards, by who paid and the nonce of the signature. It plugs into the official `@x402/core` client.
- **The contract.** A stock facilitator refuses a payment that emits any event besides the token's own transfer. That
  [keeps out](https://github.com/x402-foundation/x402/issues/3352) accounts whose spending limit publishes one, as
  OpenZeppelin's does. By default it also refuses a network fee above 50,000 stroops. So an agent payment emits nothing, writes
  one record and never extends storage. Owner calls pay for storage instead.
- **The rent of the money.** What an account has in a token is a record of that token, and its rent is added to payments: on
  testnet we saw the fee grow by about 3,600 stroops for every idle day. After about nine such days a stock facilitator would
  have refused the agent, so `init`, `allow` and `renew` pay that rent 60 days ahead.
