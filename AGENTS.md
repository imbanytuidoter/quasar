# AGENTS.md

Quasar is a wallet for AI agents: a Soroban smart account, and the program that pays x402 services from it. Each signed
payment is saved to disk before it is sent, so an agent that is killed right after paying finds it with its next call and does
not pay again. If the seller supports payment identifiers, that call gets the page. The agent key is Ed25519 and limited per
service: a day, a payment and an end date. The owner key is ML-DSA-65. See [README.md](README.md) for the why, and `docs/` for how
to use it, how it works after each kind of crash, its limits, and what was tried on testnet.

## Run everything

```sh
npm install
npm test
npm run lint
npm run demo
npm run verify
npm run crashes
npm run try
```

Needs Node.js 22.12+ and internet access, no keys and no configuration (`node quasar --help` lists what
can be set). `npm run demo` uses Stellar testnet, friendbot and the x402.org facilitator (and the same code
here for what that one does not get done), takes two to three minutes and rewrites `evidence/run.json`. It exits
non-zero if any payment or any refusal goes differently than expected. `npm run verify` takes seconds: it compares
`evidence/run.json` with the public ledger, sends nothing, and exits non-zero if a payment or a refusal is not there as
recorded. Why something was refused it does not compare: the ledger keeps only that it was.
`npm run crashes` kills the official client and Quasar at ten moments of a purchase, or at as many as it is told to, takes four
minutes and rewrites `evidence/crashes.json`.
`npm run try` serves a page to try all of it by hand, on http://127.0.0.1:8404 until it is stopped.
`npm test` opens the panel and that page in Brave, Chrome, Edge or Chromium without a window, or in the browser that `BROWSER_PATH`
names. Without any it skips those tests.

Contract work also needs Rust with the `wasm32v1-none` target and Stellar CLI 30+:

```sh
npm run test:contract
npm run build:contract
```

On Windows, if the build stops at the linker, run
`rustup override set stable-x86_64-pc-windows-gnu` in this folder first.

## Where things are

- Contract rules: `__check_auth` and `Approval::after` in `contracts/account/src/lib.rs`, tests in `test.rs`.
- Every transaction goes through `Chain.prepare` in `js/chain.js`: write the authorization, sign it, simulate.
- Everything the commands, the panel and the MCP server do is a method of `Wallet` in `js/wallet.js`.
- The panel is `js/panel.js`, the server, and `panel/`, a page without a build step or dependencies.
- x402: `x402/scheme.js` builds a payment, `x402/agent.js` pays, `x402/service.js` sells, `x402/facilitator.js` finds who
  settles, and asks the ledger before a buyer hears that nothing was paid.
- A payment on its way is a file in `payments/`: `js/payments.js`, used by `#pay` and `#earlier` in `js/wallet.js`. With `keep`,
  as the MCP server pays, the page is put into the same file as soon as it has come. `js/answers.js` notices when a page has been
  read to its end or has broken off. `nameOf` decides which calls are for the same thing, and `turn` keeps the purchases of one
  program from meeting at the facilitator.
- The same memory for an ordinary account and the official x402 client: `x402/memory.js`, a wrapper around `fetch`.
- What Quasar would never send, because the account refuses it, `try/insist.js` sends all the same, as a thief would.
- What the demo compares with, the official x402 client with an ordinary account, without this memory and with it: `try/ordinary.js`.
- What stands on the ledger of a recorded run: `try/ledger.js`.
- What a crash costs at many moments of a purchase, with the official client and with Quasar: `crashes.js`.
- The page to try: `try/build.js` puts the code of `js/` and `x402/` into a web page as it is. `try/node.js` stands in for what that
  code takes from Node.js, `try/world.js` has the account, the shop, the panel and the agent, which is a worker so that it can be
  killed, and `try/page.js` is what is seen. So `js/` and `x402/` may use only what `try/node.js` and `try/globals.js` have.
- Tests: a file for each module, but `js/refusals.js` is tested in `chain.test.js`, `x402/agent.js` in `service.test.js`,
  `js/answers.js` in `wallet.test.js` and `payments.test.js`, and `quasar.js` in `cli.test.js`. `page.test.js` and
  `visit.test.js` open the panel and the page to try in a browser without a window, by `test/browser.js`. What they share is in
  `test/helpers.js`. `demo.js`, `verify.js`, `crashes.js`, `try/ordinary.js` and `try/world.js` have no tests of their own: after a
  change there run the demo, the check and the crashes, and go through the page to try.

## Rules

- Testnet only. Never commit `.quasar/` or any key.
- Write the failing test first, for contract rules above all.
- An agent payment must emit no contract event and must not extend storage: stock x402 facilitators
  refuse it otherwise. Two tests in `test.rs` hold this. For the same reason owner calls pay the rent of
  the token's record of our money ahead, see `js/lifetime.js`.
- The agent side (`fetch`, `price`, `ask`, `status` and `history` of `Wallet`, and `mcp`) must never read
  `owner.json`. What it asks for approves nothing: the panel reads the price and the address again from the page itself.
- The agent's side can write `agent.json`, so only addresses are taken from it, checked in `readAgent` in `js/wallet.js`.
  Names and decimals of tokens come from the network (`#token`), and the account has to be the one in the owner's file (`#ours`).
  The name of a service there is only a name: wherever the owner decides something, the address that is paid stands beside it.
- It can write into `payments/` too. So whatever the owner sees of a payment there is checked first (`unfinished`), no words are
  taken from it, and only files that `putDown` could have named are cleared away (`filesIn`, both in `js/payments.js`).
- No limit holds the owner key back. So `payAsOwner` shows the price to `agree` before it signs, and `init` wants a password for the key.
- The panel signs with the owner key. Every request to it needs the secret from the link and the right
  `Host`, and what comes from a service goes on the page as text, never as markup.
- What a service or an agent has written becomes one short line in `plain`. Whatever `quasar.js` prints goes through
  `visible`, and into a command to copy only through `asArgument`, all in `js/content.js`.
- Once a payment is signed, never say that it failed before the network has been asked: `landed` in `x402/scheme.js`.
  It may be shown to the same service again, but no second one is signed in the same call. It is saved to disk before it is sent
  and stays there until whoever asked has read the page to its end, or has called `payment.done()` if they passed `keep`, as the
  program can be stopped at any moment. The next call pays nothing until the network has said what became of it. An error is not
  the page: whatever goes wrong once a payment is signed leaves its file there. Only `NotPaid` takes it away.
- A client of the MCP server may stop waiting, with or without a word. So the same call joins a purchase that is going on, and gets
  one that is over once more within a minute after it was first given: `begin` in `js/mcp.js`. A purchase can be called off until its
  payment is sent. Then it goes on even if nobody waits, also after the client has closed the input. That the money has left and no
  page came is told once more too, and only the call after that pays. Twice is enough, whichever program was the first to give it.
- A program that is buying gives a sign of life on the file of its payment twice a second, and no other touches that file until
  the signs stop for three seconds. `alone` in it says that nobody waits for this purchase any more: then another program that
  is asked for the page waits for it instead of buying. `answered` says that somebody was given the page or the error and may
  not have heard. The next one gets it for a minute from then on, once, and only when the first program has ended or its input
  is closed, as then no call can come to it any more.
- Signing contexts and error codes are in `lib.rs` and again in `js/keys.js` and `js/refusals.js`. A test compares them.
- The `.json` samples in `test/fixtures/` are real answers of the network. Record new ones, do not write them by hand.
- `contracts/account/test_snapshots/` is written by the contract's tests. `test/lifetime.test.js` reads one of
  them to know where the contracts keep an approval and the money.
- After changing the contract, run `npm run build:contract`, then `npm run demo`.
- `overrides` in `package.json` lifts axios to 1.23.0: the Stellar SDK pins 1.20.0, which `npm audit` warns about.
