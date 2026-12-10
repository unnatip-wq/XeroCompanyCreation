const USAGE = 'Choose organisations with --org <key|name> or --all (see README for all options).';

export function selectOrgs(orgs, { org, all }) {
  if (all) return orgs;
  if (!org) throw new Error(USAGE);
  const wanted = org.toLowerCase();
  const hit = orgs.filter((o) => o.key === wanted || o.name.toLowerCase() === wanted);
  if (!hit.length) throw new Error(`Unknown org "${org}". Known: ${orgs.map((o) => `${o.key} (${o.name})`).join(', ')}`);
  return hit;
}
