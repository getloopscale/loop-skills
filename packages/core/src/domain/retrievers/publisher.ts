/**
 * SQL for the public id of the workspace that published a skill. A digest, so the catalogue does
 * not show the workspace ids of customers. `workspaceColumn` is a column name, never user input.
 */
export function publisherSql(workspaceColumn: string): string {
  return `'pub_' || substr(encode(sha256(convert_to(${workspaceColumn}, 'UTF8')), 'hex'), 1, 32)`;
}
