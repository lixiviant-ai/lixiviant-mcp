# Lixiviant MCP

Search the [Lixiviant workflow menu](https://lixiviant.ai/workflows/), check your balance, inspect jobs and request a quote from a local MCP client. The server uses stdio and requires Node.js 22 or newer.

**Start without a key.** Ask “Which Lixiviant workflows support actions and cost at most one credit? Show the input requirements for the first one. Stop before uploading.”

**Check MCP support before paying.** The Lixiviant API offers 114 workflows. This MCP searches that entire menu. Its file, quote, submission, cancellation and result tools cover five reviewed data checks and statistical analyses. Account history and job status are available more broadly.

Use `actions_only: true` to see the five. For other entries, the MCP returns a summary, indicative price and documentation link. `actions_supported: false` describes this client alone. Buying credits cannot change it. The [API documentation](https://lixiviant.ai/docs/) describes the separate service.

## Connect a local MCP client

Merge this entry into your client’s configuration and restart it. To upgrade, change the pinned version. The first launch downloads the [package](https://www.npmjs.com/package/@lixiviant/mcp/v/0.2.1) and its dependencies.

```json
{
  "mcpServers": {
    "lixiviant": {
      "command": "npx",
      "args": ["--yes", "@lixiviant/mcp@0.2.1"]
    }
  }
}
```

For clients with separate fields, enter the command and arguments individually. See the [live setup guide](https://lixiviant.ai/docs/mcp/) for copyable npm and GitHub configurations. On Windows, use the full path from `where.exe npx.cmd` if the client cannot resolve `npx`. A quiet terminal means the process is waiting for MCP input.

For a direct [GitHub download](https://github.com/lixiviant-ai/lixiviant-mcp/releases/download/v0.2.1/lixiviant-mcp-0.2.1.tgz), replace the package argument with the linked archive URL. npm still supplies dependencies. Verify the release digest when downloading manually.

### Codex

For a public connection in Codex, add this entry to your TOML configuration. Use only one Lixiviant entry per profile.

```toml
[mcp_servers.lixiviant]
command = "npx"
args = ["--yes", "@lixiviant/mcp@0.2.1"]
```

## Choose access

Use one mode per process. Keep `LIXIVIANT_API_ORIGIN` unset. Account traffic goes only to the official API. The public menu and readiness check never receive your key.

| Mode | Tools available |
| --- | --- |
| Default, no key | `list_workflows`, `get_workflow_schema`, `get_service_status` |
| `--account` | All public tools plus `get_account_balance`, `list_jobs`, `get_job`, `get_quote`, `list_results` |
| `--actions` | All eight above plus `upload_input_file`, `request_quote`, `accept_quote`, `download_results`, `cancel_job` |

For authenticated use, install the pinned version **before** giving the server access to secrets. From a dedicated project directory run `npm install --ignore-scripts --save-exact @lixiviant/mcp@0.2.1`. Set the MCP command to `node` with the absolute path to `node_modules/@lixiviant/mcp/dist/stdio.js` as the first argument. Append either `--account` or `--actions`.

Create a dedicated [API key](https://lixiviant.ai/console/keys/). Use your host’s secret settings to pass `LIXIVIANT_API_KEY` to the server. For read-only use, start with read access. For balances on a console-created key, also select **Read credit usage** (`billing:read`). Uploads and quotes require read, write and submit permissions. Never paste a key into a prompt or shared file.

For example, a [Codex configuration](https://developers.openai.com/codex/mcp/) for read-only account access can forward the key by name. Replace the path with the installed entry point.

```toml
[mcp_servers.lixiviant]
command = "node"
args = ["/path/to/node_modules/@lixiviant/mcp/dist/stdio.js", "--account"]
env_vars = ["LIXIVIANT_API_KEY"]
```

### Enable actions

1. Create a dedicated private local directory with an `inbox` subdirectory. Forward its absolute parent path as `LIXIVIANT_MCP_WORKSPACE`. Only place files authorized for upload in `inbox`. The server accepts plain filenames, checks role limits and rejects links. Keep other users and processes from modifying this directory during transfers.
2. Change the mode argument to `--actions`. You can upload and request quotes with the default credit limit of zero. To allow spending, forward `LIXIVIANT_MCP_MAX_CREDITS` as a positive whole number. This is a per-job limit. It does not cap total spending.
3. Restart and call `get_service_status`. Check the active mode, approval capability and per-job ceiling. Paid submissions and cancellation require a trusted client with interactive [MCP form elicitation](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation). [Claude Code](https://code.claude.com/docs/en/mcp) calls these elicitation dialogs.

The client mediates approval. A client that auto-answers forms, a separate tool with access to your key, or a compromised host can defeat local controls. Use a read-only key for unattended access. Account metadata, filenames and hashes reach the client. Downloaded file contents stay on disk unless another tool opens them.

## Search and inspect

`list_workflows` accepts `query` (ID, title, module or keywords), `domain` (exact module slug), `max_credits`, `actions_only`, `page` and `page_size` (1–25, default 20). Results include `available_domains`, `total_pages` and `actions_supported`. The [public index](https://lixiviant.ai/workflows.json) is filtered locally and cached for one minute. The server checks each entry against reviewed metadata. New or changed entries may require a package update.

Pass the exact ID as `workflow` to `get_workflow_schema`. For supported entries you get input roles, formats and sizes. Account modes add the live request schema without examples. The website price is indicative. The quote is specific to your files.

## From a free quote to verified results

A quote costs no credits. Check whether your client supports forms before considering a purchase. The account needs enough available credits when accepting a quote. If the service declines for insufficient credits, check held credits and [pricing](https://lixiviant.ai/pricing/) with the user before buying anything.

Try the [public example file](https://lixiviant.ai/commercial/examples/minimal.xml) in your workspace’s `inbox`. See the [walkthrough](https://lixiviant.ai/docs/mcp/) for the complete setup.

1. Call `upload_input_file` with `{"workflow":"qsp.audit-sbml-structure.v1","role":"request","file_path":"minimal.xml"}`. Check the length and SHA-256. Repeat for each required role when working with multiple inputs.
2. Call `request_quote` with the same `workflow` and an `inputs` object mapping each role to its `upload_id`. Supply `options` only for count table intake. If inspection is pending, wait the indicated interval and call `get_quote` with `request_id`. **Stop here for a free inspection.**
3. Review the quote ID, expiry, exact credit price and hashes. For a paid run in the same session, `accept_quote` requires `quote_id`, `expected_credits` and `confirm_spend: true`. The client must also display a separate approval form. Enter the digits shown there only if the details match. Otherwise decline. If the client lacks form support, the server declines the submission.
4. Check `get_job` with `job_id` and optional `wait_seconds` (0–30). Use `list_jobs` with `limit` (1–50, default 10) and pass `next_after` back as `after` for another page. For an active supported job, `cancel_job` requires `job_id`, `confirm_cancel: true` and interactive approval. Check the actual charge state after cancellation.
5. Use `list_results` to inspect a completed job’s manifest. `download_results` takes the same `job_id`, verifies each byte count and SHA-256, and returns a new directory relative to the workspace. Existing files are never overwritten. The total download limit is 128 MiB.

**If a connection drops during submission**, use `get_quote` with the original `quote_id` before making another request. An accepted quote identifies its existing job. Repeated acceptance of that quote does not start another job. Upload bindings are session-local. If you restart and the quote is still unaccepted, upload again and request a fresh quote.

## Run from a reviewed checkout

```sh
npm ci --ignore-scripts
npm test
node dist/stdio.js --help
```

The test suite uses synthetic data and local transports. It needs no account and spends no credits. For a local MCP connection use `node` with the absolute path to `dist/stdio.js`. See [API documentation](https://lixiviant.ai/docs/), [pricing](https://lixiviant.ai/pricing/) or [support](https://lixiviant.ai/help/). Leave credentials and private data out of reports.

## License

MIT
