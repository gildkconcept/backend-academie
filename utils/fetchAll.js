// utils/fetchAll.js
// Supabase (PostgREST) renvoie au maximum 1000 lignes par requête.
// Sans pagination, une lecture "de toute la table" est tronquée EN SILENCE
// dès que la table dépasse cette taille (statistiques et classements faux).
// fetchAll lit la requête page par page et renvoie { data, error } comme Supabase.
//
// Usage : const { data, error } = await fetchAll(() => supabase.from('x').select('...').order('id'))
// La requête doit avoir un ordre stable (terminer par une colonne unique, ex. 'id'),
// sinon des lignes peuvent être sautées ou doublées d'une page à l'autre.

const PAGE_SIZE = 1000;

async function fetchAll(buildQuery, { pageSize = PAGE_SIZE } = {}) {
  const rows = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await buildQuery().range(from, from + pageSize - 1);
    if (error) return { data: null, error };
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return { data: rows, error: null };
}

module.exports = { fetchAll, PAGE_SIZE };
