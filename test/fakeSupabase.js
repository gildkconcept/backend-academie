// Faux client Supabase pour les tests : chaque requête est passée à un « handler »
// (table, opérations) qui renvoie { data, error, count }.
function createFake(handler) {
  function builder(table) {
    const ops = [];
    const run = () => Promise.resolve(handler({ table, ops }));
    const b = new Proxy({}, {
      get(_, prop) {
        if (prop === 'then') return (res, rej) => run().then(res, rej);
        if (prop === 'single' || prop === 'maybeSingle') return () => { ops.push([prop]); return run(); };
        return (...args) => { ops.push([prop, ...args]); return b; };
      },
    });
    return b;
  }
  return {
    from: (table) => builder(table),
    rpc: (fn, args) => Promise.resolve(handler({ rpc: fn, args, ops: [] })),
    storage: { from: () => ({}) },
  };
}
const op = (ops, name) => ops.find((o) => o[0] === name);
module.exports = { createFake, op };
