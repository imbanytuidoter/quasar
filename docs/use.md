# Using it

[Back to the README](../README.md)

## The panel

```sh
node quasar panel
```

It shows the balance, what the agent may still spend today, what has left the account, what the agent asks for, and any payment
for which no page came. There you approve, limit and block services, and take the agent's key away. Every swallow on the wire
is a service the agent may pay now, seven of them at most.

Beside the name of a service is always the address that is paid, since a program on the agent's side could change the name.

The page is served to this computer only. The link carries a secret, new on every start, and without it the panel shows nothing
and does nothing. It asks for the password of your key, which stays in the page until you close it.

## The command line

`node quasar` lists every command.

| Command | What it does |
|---|---|
| `init` | Opens an account with 100 test XLM. You choose a password for your key |
| `allow <page> <n> --max <n> --days <n>` | Lets the agent pay this service `n` a day, `--max` in one payment, for so many days. `--token USDC` sets the limit in USDC |
| `block <page>` | Takes that back |
| `price <page>` | What a page costs, and whether the agent may pay it. Pays nothing |
| `pay <page>` | Pays as the agent does. With `--as-owner` it pays with your own key, past every limit, so it shows you the price first, or takes the most you would pay with `--max` |
| `status`, `history` | The money, the limits and what is left today; what has left the account in the last day |
| `send` | Sends money anywhere, with your key |
| `renew` | Keeps the account active for 30 days from now, or wakes it up |
| `agent-key replace`, `owner-key replace` | Replaces a key |
| `panel`, `service`, `mcp` | The panel, a paid page to try, and the server for your agent |

## Put money in

Send it to the address of the account, which starts with C: **Copy address** in the panel. On testnet
`https://friendbot.stellar.org/?addr=<address>` puts 10,000 XLM there, and Circle gives out
[test USDC](https://faucet.circle.com).

## Shops of others

These have nothing to do with us. Our agents have paid the first one [twice](testnet.md#other-payments), through a facilitator
that is not x402.org's. It sleeps while nobody uses it, and takes about a minute to wake up.

| What it sells | Page | Price |
|---|---|---|
| [Token Scout](https://github.com/roman-yatsemirskyi/stellar-token-scout): is this Stellar token genuine? | `https://stellar-token-scout.onrender.com/api/x402/check?asset=USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN` | 1 XLM |
| Stellar's own x402 demo | `https://stellar.org/x402-demo/api/protected/testnet` | 0.01 USDC |
| The demo of [Rail402](https://github.com/tolgayayci/rail402), a facilitator | `https://demo.rail402.dev/weather` | 0.001 USDC |

## Your own agent

Any agent that speaks MCP can use the account. **Copy settings** in the panel gives you what to add to its MCP settings, and so
does `node quasar mcp` in a terminal:

```json
{
  "mcpServers": {
    "quasar": { "command": "node", "args": ["/path/to/quasar/quasar.js", "mcp"] }
  }
}
```

| Tool | What the agent does with it |
|---|---|
| `paid_fetch` | Requests a page, pays if it has to, and gets the text or the image |
| `check_price` | Learns what a page costs, and whether it may pay |
| `ask_owner` | Asks you to approve a page or raise its limits, with a reason |
| `wallet_status` | Sees the balance, the limits, what is left today, its last payments, and any for which it has no page yet |

Let your agent wait at least 60 seconds for a tool: a purchase takes three to nine, and to find out after a crash what became of
a payment can take 40, or more if the network or the service is slow. For OpenAI's Agents SDK that is
`MCPServerStdio(..., client_session_timeout_seconds=60)`. If it stops waiting earlier, the same call later goes on from there.

## In JavaScript

```js
import { Wallet } from 'quasar-account'; // after `npm install /path/to/quasar`

const wallet = await Wallet.open();
const { response, payment } = await wallet.fetch('http://127.0.0.1:8402/fees');
const page = await response.json();
console.log(page, payment?.hash); // no payment if the page was free
```

It asks twice, first for the price and then with the payment, so a body has to be something that can be sent again: text, bytes
or a form, but not a stream. The address is a text or a `URL`. If the page breaks off, or the program is stopped before it has
read it to the end, the next `fetch` for the same page starts with the same payment. With `keep: true` that holds until the
program calls `payment.done()`, for example when it has saved the page. If it could not save it and goes on, it calls
`payment.done(false)`, and its next `fetch` gets the page again. Without that it would pay again. `payment.earlier` says when the
money left, if an earlier call has paid.

## Only the memory

For an ordinary Stellar account with the official x402 client. Run `npm install` in Quasar's folder first, and then
`npm install /path/to/quasar @x402/fetch @x402/stellar` in yours. Save this there as `memory.mjs`:

```js
import { wrapFetchWithPayment, x402Client } from '@x402/fetch';
import { createEd25519Signer } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/client';
import { withMemory } from 'quasar-account/memory';

const signer = createEd25519Signer(process.env.ACCOUNT_SECRET, 'stellar:testnet');
const XLM = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC'; // the client pays in dollars only, unless it is told more:
const allowedAssets = [{ network: 'stellar:testnet', asset: XLM, maxAmountPerPayment: '5000000' }]; // half an XLM in one payment
const client = new x402Client().setSpendControls({ allowedAssets }).register('stellar:testnet', new ExactStellarScheme(signer));
const pay = wrapFetchWithPayment(withMemory(fetch, { folder: './memory' }), client);
const response = await pay('http://127.0.0.1:8402/fees');
console.log(await response.text());
```

It buys from `node quasar service`, which has to run in Quasar's folder, and pays from the account whose secret key is in
`ACCOUNT_SECRET`. This makes such an account on testnet, puts test XLM there and prints its key. Then start the program:

```sh
node -e "const k = require('@stellar/stellar-sdk').Keypair.random(); fetch('https://friendbot.stellar.org/?addr=' + k.publicKey()).then(() => console.log(k.secret()))"
ACCOUNT_SECRET=S... node memory.mjs
```

In PowerShell the last line is `$env:ACCOUNT_SECRET = 'S...'; node memory.mjs`.

- Every account needs a folder of its own. The payments are in `payments` in that folder.
- A payment is dropped once its page has been read to the end, so read every answer to its end, even if you need only its status. An
  answer that nobody has read keeps its payment until the program ends, and the next program gets the same page for it. While the
  program is running, the same call is another purchase.
- Two calls for the same thing at once are two purchases. To stop waiting for one, end it with a `signal`. Once the payment is sent,
  Node.js may forget that signal, with the memory or without: the official client passes on a copy of the request.
- If an earlier payment went through and the service does not give the page for it, a call fails with an error that has its
  `hash`, and the one after that pays again. If the network does not say what became of it, or the service does not work now, a call
  fails too, and pays nothing.
- After a crash a call can take a minute until the network has said what became of the payment, and longer at a service that is slow.
  One that you end sooner has paid nothing, and the next one asks again.
- A payment is not sent if the service could take the money for more than an hour. Until that is over, nobody can say that it
  will not.
- It remembers payments of a fixed price (`exact`) on Stellar testnet, in version 2 of x402. All others go through as they are.
- `npm audit` may warn about axios, whose version the Stellar SDK pins. `"overrides": { "axios": "1.23.0" }` in your `package.json`
  lifts it, as Quasar does in its own.

You can also pay from a Quasar account with that client: the scheme is then `QuasarExactScheme`, with the agent's key.

```js
import { readFile } from 'node:fs/promises';
import { wrapFetchWithPayment, x402Client } from '@x402/fetch';
import { AgentKey } from 'quasar-account/keys';
import { withMemory } from 'quasar-account/memory';
import { QuasarExactScheme } from 'quasar-account/scheme';

const { account, agentSecret } = JSON.parse(await readFile('/path/to/quasar/.quasar/agent.json', 'utf8'));
const scheme = new QuasarExactScheme({ account, key: new AgentKey(agentSecret) }); // never the owner key: it has no limits
const XLM = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const allowedAssets = [{ network: 'stellar:testnet', asset: XLM, maxAmountPerPayment: '5000000' }];
const client = new x402Client().setSpendControls({ allowedAssets }).register('stellar:testnet', scheme);
const pay = wrapFetchWithPayment(withMemory(fetch, { folder: './memory' }), client);
const response = await pay('http://127.0.0.1:8402/fees');
console.log(await response.text());
```

## Keys

Keys are in `.quasar/`, which git ignores. An agent's process reads `agent.json`, leaves what it asks you for in `requests/`, and
keeps each payment in `payments/` until the agent has the page for it. `owner.json` is needed only for owner commands and the
panel.

An agent that can read files or run commands on your computer could use `owner.json` too, to raise its own limits or send
everything away. So `init` does not go on without a password, unless you say `--no-password`, and `node quasar owner-key password`
changes it. The file is encrypted with AES-256-GCM under a scrypt key. That stops an agent, not a program that has taken over your
computer and waits for you to type. There is no way to recover a forgotten password. You can also keep the file elsewhere, for
example on a USB drive, and point to it with `--owner-key <file>`. `agent.json` stays plain text, since the agent has to use it
alone.

Keep a copy of `owner.json`: without this key nobody can move the money. After `owner-key replace` make a new one, since a copy of
the old key can no longer do anything.

If `agent.json` is lost or damaged, move what is left of it away and run `node quasar init`: `owner.json` brings the account back.
The agent then needs a new key. Services approved before still are, but each is listed again only when the agent pays it or you
approve it again.

| Variable | Meaning | Default |
|---|---|---|
| `QUASAR_HOME` | Folder with the keys and the payments on their way | `.quasar` in this folder, or in your home folder if Quasar is inside `node_modules` |
| `QUASAR_RPC_URL` | Stellar RPC server | `https://soroban-testnet.stellar.org` |
| `QUASAR_PASSWORD` | Password of the owner key, for scripts. Never give it to the agent's process | none, you are asked |
