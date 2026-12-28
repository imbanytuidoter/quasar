// The program of the agent: the MCP server that `node quasar mcp` starts, with messages in place of lines. It is a thread of its own,
// so the page can kill it at any moment, like any program can be killed. Files and the shop are on the other side.
import { handle } from '../js/mcp.js';
import { Wallet } from '../js/wallet.js';
import { connect } from './line.js';
import { keepThere } from './node.js';
import { reach } from './shop.js';

const purchases = new Map();
const ask = connect(self, { mcp: (message) => handle(message, () => Wallet.open(), undefined, purchases) });
keepThere(ask);
reach((...asked) => ask('shop', ...asked));
