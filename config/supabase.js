const { createClient } = require('@supabase/supabase-js');
require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY; 

console.log('🔌 SUPABASE_URL:', supabaseUrl);
console.log('🔑 SERVICE_ROLE_KEY:', supabaseKey ? 'définie ✅' : 'manquante ❌');

if (!supabaseUrl || !supabaseKey) {
  console.error('❌ Erreur: Variables d\'environnement manquantes!');
  console.error('   Vérifie que .env existe à la racine');
  process.exit(1);
}

// Sur une connexion Internet instable, une partie des connexions vers Supabase échoue
// avant même d'être établie (« fetch failed », UND_ERR_CONNECT_TIMEOUT). Dans ce cas la
// requête n'est jamais partie : on peut la relancer sans risque de l'exécuter deux fois.
const CONNECT_ERRORS = new Set(['UND_ERR_CONNECT_TIMEOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);
async function fetchWithRetry(input, init) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(input, init);
    } catch (err) {
      const code = err?.cause?.code || err?.code;
      if (attempt >= 2 || !CONNECT_ERRORS.has(code) || init?.signal?.aborted) throw err;
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
  }
}

const supabase = createClient(supabaseUrl, supabaseKey, {
  auth: {
    persistSession: false,
  },
  global: { fetch: fetchWithRetry },
});

module.exports = supabase;