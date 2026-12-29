/** What a request can run into. Every way in turns them into an answer: the page's API, the MCP server, the setup. */
export class NotFound extends Error {}
export class Conflict extends Error {}
