/**
 * SQL for the public id of the workspace that published a skill. A salted digest, so the
 * catalogue neither shows the workspace ids of customers nor confirms a guess of one. `workspaceColumn` is a column name, never user input.
 */
export function publisherSql(workspaceColumn: string): string {
  return `'pub_' || substr(encode(sha256(convert_to((SELECT salt FROM publisher_salt) || ${workspaceColumn}, 'UTF8')), 'hex'), 1, 32)`;
}
