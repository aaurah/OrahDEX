export function requireExpectedBsvDatabaseIdentity(identity) {
  if (!identity || typeof identity !== "object") {
    throw new Error("Expected BSV database identity is required.");
  }
  for (const [field, label] of [
    ["databaseName", "database name"],
    ["schemaName", "schema name"],
    ["serverAddress", "server address"],
    ["databaseUser", "database user"],
  ]) {
    if (typeof identity[field] !== "string" || !identity[field].trim()) {
      throw new Error(`Expected BSV database ${label} is required.`);
    }
  }
  if (!Number.isSafeInteger(identity.serverPort) || identity.serverPort < 1 || identity.serverPort > 65535) {
    throw new Error("Expected BSV database server port must be between 1 and 65535.");
  }
  return {
    databaseName: identity.databaseName.trim(),
    schemaName: identity.schemaName.trim(),
    serverAddress: identity.serverAddress.trim(),
    serverPort: identity.serverPort,
    databaseUser: identity.databaseUser.trim(),
  };
}

export async function readBsvDatabaseIdentity(client, expectedIdentity) {
  const expected = requireExpectedBsvDatabaseIdentity(expectedIdentity);
  await client.query(
    "SELECT set_config('search_path', quote_ident($1), true)",
    [expected.schemaName],
  );
  const { rows: [row] } = await client.query(
    `SELECT current_database() AS database_name,
            current_schema() AS schema_name,
            inet_server_addr()::text AS server_address,
            inet_server_port() AS server_port,
            current_user AS database_user,
            transaction_timestamp()::text AS snapshot_at`,
  );
  const metadata = {
    databaseName: row?.database_name ?? null,
    schemaName: row?.schema_name ?? null,
    serverAddress: row?.server_address ?? null,
    serverPort: row?.server_port ?? null,
    databaseUser: row?.database_user ?? null,
    snapshotAt: row?.snapshot_at ?? null,
  };
  const matches = metadata.databaseName === expected.databaseName &&
    metadata.schemaName === expected.schemaName &&
    metadata.serverAddress === expected.serverAddress &&
    Number(metadata.serverPort) === expected.serverPort &&
    metadata.databaseUser === expected.databaseUser;
  return { metadata, matches };
}

/** Positive sanity floor, mirroring the verifier's --minimum-wallet-rows. */
export function requireMinimumWalletRows(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("--minimum-wallet-rows must be a positive integer sanity floor.");
  }
  return value;
}

export function getOperatorArgumentValue(argv, name) {
  const prefix = `${name}=`;
  const inline = argv.find((argument) => argument.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

export function expectedIdentityFromArguments(argv) {
  return requireExpectedBsvDatabaseIdentity({
    databaseName: getOperatorArgumentValue(argv, "--expected-database-name"),
    schemaName: getOperatorArgumentValue(argv, "--expected-schema-name"),
    serverAddress: getOperatorArgumentValue(argv, "--expected-server-address"),
    serverPort: Number(getOperatorArgumentValue(argv, "--expected-server-port")),
    databaseUser: getOperatorArgumentValue(argv, "--expected-database-user"),
  });
}
