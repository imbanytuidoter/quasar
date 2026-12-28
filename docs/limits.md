# What Quasar cannot do yet

[Back to the README](../README.md)

**Testnet only and not audited. Do not put real money in it.** There is no switch for mainnet, on purpose. That takes an outside
audit of the contract, its upload there, and the network's own addresses in `js/chain.js`, `js/wallet.js` and `x402/scheme.js`.

## Sellers

- **Few support payment identifiers yet.** Of the 3,985 sites in Coinbase's
  [public directory](https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources) 139 say that they do, and 7 of the 21 that
  take payments on Stellar's mainnet (26 December 2026). That is what they say, we have not tried them. None of the three pages in
  [Shops of others](use.md#shops-of-others) says so.
- **Without them the page can be lost.** If your agent and Quasar go down together before the page has come, the next call has the
  transaction, not the page. It says so, and only your limits keep the agent from paying once more.
- **With them it can be too late.** Every seller keeps a page as long as it likes. Ours does so for an hour, like the example in the
  [documentation](https://docs.x402.org/extensions/payment-identifier) of the extension, which speaks of five minutes to 24 hours.
  Whoever comes back later gets the transaction, not the page.
- **Such a seller needs no code of ours.** We also wrote one that follows only that documentation, killed an agent that had
  [paid it once](https://stellar.expert/explorer/testnet/tx/577ead3ced888edfa9f0c3879425be99f9271cc509907c0988ca4f18c84104a1),
  and its next call got the page.
- **A few services have to be opened first.** One that is paid at a contract address, and has never had anything in that token, costs
  more to pay than a facilitator takes. You are told so, and send it any amount with your own key.
- **A page has about 40 seconds.** Most services take the money when the page is ready, and by then the signature has to be still
  good. The agent is told so when that was the reason.
- **The demo's paid service is ours**, runs on your computer and sells one thing: live network fee levels. The payments to it are
  real testnet transactions. In the [recorded run](testnet.md) x402.org settled every one made over x402.
- **We have paid in XLM and in
  [a test token of our own](https://stellar.expert/explorer/testnet/tx/c0c8b21d802388ed4a9e45b159dc4125d868b5ab97324bae91d6f6f2eee38e15)**,
  not yet in Circle's USDC. The contract treats every Stellar token the same way.
- **"Paid" is the word of the service** when it sends a receipt with the page. What has really left the account in the last day is in
  `history`, `wallet_status` and the panel, which ask the network.

## After a crash

- **A payment is remembered for 30 hours**, and by one computer: the memory is a folder on its disk. The same call from another
  computer, or from a new container, pays. Keep [that folder](use.md#keys) on a disk that stays.
- **Purchases wait for each other within one program only.** Two programs with payments at the same moment can still meet at
  x402.org. Then one of them is told that nothing was paid.
- **Ledgers can be full.** x402.org offers the least for a place in one, so a payment that it submits can be left out. Then nothing
  was paid. What Quasar submits by itself offers up to 0.1 XLM, and is charged as much as the cheapest place in that ledger.
- **An agent is handed text and images.** It pays for a PDF or another file too, and gets one line that says what it was. Text over
  100,000 characters is cut. The command line and JavaScript give all of it.
- **Pages over 4 MB are not kept** for the next call.
- **On Windows the server ends together with its agent**, so a page that has not come by then depends on the seller. It is the same
  in a systemd service or a container that ends with the agent. On macOS only [a test](../test/cli.test.js) of this was run.

## Keys and limits

- **The agent's key is not post-quantum.** Its payments would be headers of about 8 KB, which some servers may refuse (next
  point). Whoever breaks it gets the allowance, not the account.
- **A payment signed by the owner is a header of about 8 KB**, because a post-quantum signature is long. A server that takes no more
  than that, as nginx and Apache do by default, may refuse it, and then nothing is paid. The agent's payments are about 3 KB.
- **An approval is for an address, not for a page.** Every page that is paid at the same Stellar address shares its limits. The page
  of a stranger can name that address too: then the shop is paid, and the stranger may get what was bought.
- **There is no limit for the whole account.** What the agent can spend in a day is the sum of all your approvals, which the panel
  and `status` show.
- **Limits reset at 00:00 UTC**, so up to two days' worth can move around midnight. They also start afresh when you block a service
  and approve it again.
- **The rules of an account cannot be changed, by us or by you.** The contract has no upgrade function. A new version means a new
  account, and moving the money there with `send`. The same goes for the kind of key: should ML-DSA-65 not be enough one day, a
  stronger one takes a new account.

## Your computer and the network server

- **The list of approved services is in `agent.json`**, since the contract answers only about a service it is asked about. A program
  that can change this file cannot approve a service or raise a limit. It can hide a service, hide payments in tokens other than
  XLM and USDC, or rename a service, so the address stands beside every name. It can also make `status` show another account, and
  the panel notices that. Taking the agent's key away stops every payment.
- **The panel sees the requests of agents on the same computer**, because a request is a file next to `agent.json`. It shows the last
  five, for a day.
- **A program that can write into `payments/`** can give your agent a page that no service has sent. It can also take a saved payment
  away, and then the next call pays again, within your limits. The panel and `status` show the last ten payments without a page, and
  such a program can put made-up ones there.
- **What you see comes from one network server**, Stellar's public one unless you choose another. A dishonest server cannot change
  whom you pay or how much. It can show a wrong balance, or say that a service is blocked or a key replaced when it is not. It can
  say that a payment did not go through when it did, and then the next call pays again, within your limits. It can send a payment
  that it called refused, keep a signed payment valid for months, or ask for a network fee of up to 10 XLM, above which nothing is
  signed. XLM and USDC are built in. For any other token it could give a wrong number of decimals, and then a limit you set or a sum
  you send is not what you typed. Such a token is shown with its address, for it can call itself USDC too.
- **The page to try it on** was tried in Brave, not in Safari or Firefox. Its keys are gone when you close it.

## Rent

- **Accounts have to be renewed.** Stellar archives contract storage that nobody pays rent for, and the agent's payments do not pay
  it. `node quasar status` shows how long everything stays active and what is asleep, and `node quasar renew` keeps the account, its
  money and every approval active for 30 days from now. It also wakes an account that is archived already. None of ours is that old,
  so we tried the same code on an abandoned contract of somebody else:
  [restored](https://stellar.expert/explorer/testnet/tx/7a26a8a229433a4d35f336dae0515b2873f38eefa77852e222187019fbf7ffca),
  [extended](https://stellar.expert/explorer/testnet/tx/acade530718be9aae4e73b461d32c2c3ae06b7a225bdcf988e084a0ea6930ac1).
- **Testnet is wiped** a few times a year, together with every account on it. No date for the next time had been
  [announced](https://developers.stellar.org/docs/networks) on 26 December 2026.
- **The contract code is rented too.** Whoever opens the first account pays for that:
  [2.87 XLM](https://stellar.expert/explorer/testnet/tx/008a1baa1b1918b9e7bab974de115a3453e79823f80b763fa684a0e3381e5da1) in our
  test, and [0.85](https://stellar.expert/explorer/testnet/tx/ad1498d015a2256fd3664d4711f32e2e2e03bf1869326926b9e772edd9747548) for
  the upload. Accounts share the code, so opening the next one cost 0.11.
