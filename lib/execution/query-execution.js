const { randomUUID } = require("node:crypto");

// IOPub echoes the parent header, including the message ID, to every client.
// The marker identifies background work, never who may receive the result.
const prefix = "lumine_query_";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

exports.queryId = () => prefix + randomUUID();
exports.isQueryExecution = (header) =>
  header?.msg_type === "execute_request" &&
  typeof header.msg_id === "string" &&
  header.msg_id.startsWith(prefix) &&
  uuid.test(header.msg_id.slice(prefix.length));
