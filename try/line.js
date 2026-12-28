// Calls between the page and the thread of the agent, both ways.

/** Answers what the other side asks with the functions in `mine`, and returns a function that asks the other side. */
export function connect(port, mine) {
  const waiting = new Map();
  let last = 0;
  const answer = async ({ id, name, args }) => {
    try {
      if (!mine[name]) throw new Error(`nothing here is called ${name}`);
      port.postMessage({ id, value: await mine[name](...args) });
    } catch (e) {
      port.postMessage({ id, error: { message: e.message, code: e.code } }); // an Error would lose its code on the way
    }
  };
  port.onmessage = ({ data }) => {
    if (data.name) return void answer(data);
    const { done, failed } = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error) failed(Object.assign(new Error(data.error.message), { code: data.error.code }));
    else done(data.value);
  };
  return (name, ...args) => new Promise((done, failed) => {
    waiting.set(++last, { done, failed });
    port.postMessage({ id: last, name, args });
  });
}
