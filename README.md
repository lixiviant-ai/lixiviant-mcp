# Lixiviant MCP

Search all 118 public [Lixiviant workflows](https://lixiviant.ai/workflows/) across 11 modules, inspect schemas and account jobs, upload files or reuse upstream artifacts, request free fixed-price quotes, run interactively approved jobs and download SHA-256 verified results from a local MCP client. The server uses stdio and requires Node.js 22 or newer.

**Start without a key.** Ask “Find Lixiviant workflows for bulk RNA-seq or FastQC, show the input requirements for the first one, and stop before uploading.”

**Free quotes before any spend.** All 118 public API workflows support discovery, file uploads, free quotes, approved execution, cancellation and verified downloads in `--actions` mode. Browsing requires no key. Paid runs are disabled by default (`LIXIVIANT_MCP_MAX_CREDITS=0`) and require a per-job ceiling plus separate interactive approval in a trusted MCP client. See the [API documentation](https://lixiviant.ai/docs/) for full workflow specifications.

## Connect a local MCP client

Merge this entry into your client’s configuration and restart it. To upgrade, change the pinned version. The first launch downloads the [package](https://www.npmjs.com/package/@lixiviant/mcp/v/0.3.1) and its dependencies.

```json
{
  "mcpServers": {
    "lixiviant": {
      "command": "npx",
      "args": ["--yes", "@lixiviant/mcp@0.3.1"]
    }
  }
}
```

For clients with separate fields, enter the command and arguments individually. See the [live setup guide](https://lixiviant.ai/docs/mcp/) for copyable npm and GitHub configurations. On Windows, use the full path from `where.exe npx.cmd` if the client cannot resolve `npx`. A quiet terminal means the process is waiting for MCP input.

For a direct [GitHub download](https://github.com/lixiviant-ai/lixiviant-mcp/releases/download/v0.3.1/lixiviant-mcp-0.3.1.tgz), replace the package argument with the linked archive URL. npm still supplies dependencies. Verify the release digest when downloading manually.

### Codex

For a public connection in Codex, add this entry to your TOML configuration. Use only one Lixiviant entry per profile.

```toml
[mcp_servers.lixiviant]
command = "npx"
args = ["--yes", "@lixiviant/mcp@0.3.1"]
```

## Choose access

Use one mode per process. Keep `LIXIVIANT_API_ORIGIN` unset. Account traffic goes only to the official API. The public menu and readiness check never receive your key.

| Mode | Tools available |
| --- | --- |
| Default, no key (3 tools) | `list_workflows`, `get_workflow_schema`, `get_service_status` |
| `--account` (8 tools) | All public tools plus `get_account_balance`, `list_jobs`, `get_job`, `get_quote`, `list_results` |
| `--actions` (14 tools) | All eight above plus `upload_input_file`, `import_input_source`, `request_quote`, `accept_quote`, `download_results`, `cancel_job` |

For authenticated use, install the pinned version **before** giving the server access to secrets. From a dedicated project directory run `npm install --ignore-scripts --save-exact @lixiviant/mcp@0.3.1`. Set the MCP command to `node` with the absolute path to `node_modules/@lixiviant/mcp/dist/stdio.js` as the first argument. Append either `--account` or `--actions`.

Create a dedicated [API key](https://lixiviant.ai/console/keys/). Use your host’s secret settings to pass `LIXIVIANT_API_KEY` to the server. For read-only use, start with read access. For balances on a console-created key, also select **Read credit usage** (`billing:read`). Uploads and quotes require read, write and submit permissions. Never paste a key into a prompt or shared file.

For example, a [Codex configuration](https://developers.openai.com/codex/mcp/) for read-only account access can forward the key by name. Replace the path with the installed entry point.

```toml
[mcp_servers.lixiviant]
command = "node"
args = ["/path/to/node_modules/@lixiviant/mcp/dist/stdio.js", "--account"]
env_vars = ["LIXIVIANT_API_KEY"]
```

### Enable actions

1. Create a dedicated private local directory with an `inbox` subdirectory. Forward its absolute parent path as `LIXIVIANT_MCP_WORKSPACE`. Only place files authorized for upload in `inbox`. The server accepts plain filenames, checks role limits (streaming files larger than 16 MiB up to the workflow role limit, max 1.5 GiB) and rejects links. For roles that accept `.gz` files (`gzip: true`), place the `.gz` file in `inbox` and upload its raw bytes unchanged. Keep other users and processes from modifying this directory during transfers.
2. Change the mode argument to `--actions`. You can upload, bind upstream job artifacts or installed references, and request free quotes with the default credit limit of zero. To allow spending, forward `LIXIVIANT_MCP_MAX_CREDITS` as a positive whole number. This is a per-job limit. It does not cap total spending.
3. Restart and call `get_service_status`. Check the active mode, approval capability and per-job ceiling. Paid submissions and cancellation require a trusted client with interactive [MCP form elicitation](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation) (supported by clients such as [Claude Code](https://code.claude.com/docs/en/mcp), Codex and VS Code). Clients without form support can still upload files and request free quotes, and the returned `quote_id` can be accepted through an elicitation-capable client or the Lixiviant API.

The client mediates approval. A client that auto-answers forms, a separate tool with access to your key, or a compromised host can defeat local controls. Use a read-only key for unattended access. Account metadata, filenames and hashes reach the client. Downloaded file contents stay on disk unless another tool opens them.

## Search and inspect

`list_workflows` accepts `query` (ID, title, module, tool name such as `DESeq2`/`FastQC`/`Scanpy`/`MaxQuant`, file format or keywords), `domain` (exact module slug), `max_credits`, `actions_only`, `page` and `page_size` (1–25, default 20). Results include `available_domains`, `total_pages` and `actions_supported`. The [public index](https://lixiviant.ai/workflows.json) is validated locally and cached for one minute.

Pass the exact ID as `workflow` to `get_workflow_schema`. Public mode returns input roles, formats, gzip flags, byte limits and documentation links for all 118 workflows. Account and actions modes add the live API `request_schema`, `accepts_options`, `max_options_bytes`, `input_role_sets` (when alternative input combinations apply) and `published_input_only_roles`. Pass `include_examples: true` when you also want top-level schema examples. The website price is indicative; a free quote returns the exact fixed price for your files.

## From a free quote to verified results

A quote costs no credits. Check `get_service_status` before starting a paid run. The account needs enough available credits when accepting a quote. If the service declines for insufficient credits, check held credits and [pricing](https://lixiviant.ai/pricing/) with the user before buying anything.

Try the [public example file](https://lixiviant.ai/commercial/examples/minimal.xml) in your workspace’s `inbox`. See the [walkthrough](https://lixiviant.ai/docs/mcp/) for the complete setup.

1. Call `upload_input_file` with `{"workflow":"qsp.audit-sbml-structure.v1","role":"request","file_path":"minimal.xml"}`. Check the length and SHA-256. Repeat for each required role when working with multiple inputs. To reuse a published artifact from a completed job on your account or bind a module-installed reference without uploading local bytes, call `import_input_source` instead.
2. Call `request_quote` with the same `workflow` and an `inputs` object mapping each role to its `upload_id`. Pass `options` whenever `get_workflow_schema` reports `accepts_options: true`. If inspection is pending, wait the indicated interval and call `get_quote` with `request_id`. **Stop here for a free inspection.**
3. Review the quote ID, expiry, exact credit price and hashes. For a paid run in the same session, `accept_quote` requires `quote_id`, `expected_credits` and `confirm_spend: true`. The client must also display a separate approval form. Enter the digits shown there only if the details match. Otherwise decline. If the client lacks form support, the server declines the submission without spending credits.
4. Check `get_job` with `job_id` and optional `wait_seconds` (0–30). Use `list_jobs` with `limit` (1–50, default 10) and pass `next_after` back as `after` for another page. For an active job, `cancel_job` requires `job_id`, `confirm_cancel: true` and interactive approval. Check the actual charge state after cancellation.
5. Use `list_results` to inspect a completed job’s manifest (including `artifact_id` values for downstream chaining). `download_results` takes the same `job_id`, verifies each byte count and SHA-256, and returns a new directory relative to the workspace. Existing files are never overwritten. The total download limit is 256 MiB.

**If a connection drops during submission**, use `get_quote` with the original `quote_id` before making another request. An accepted quote identifies its existing job. Repeated acceptance of that quote does not start another job. Upload bindings are session-local. If you restart and the quote is still unaccepted, upload or import again and request a fresh quote.

## Run from a reviewed checkout

```sh
npm ci --ignore-scripts
npm test
node dist/stdio.js --help
```

The test suite uses synthetic data and local transports. It needs no account and spends no credits. For a local MCP connection use `node` with the absolute path to `dist/stdio.js`. See [API documentation](https://lixiviant.ai/docs/), [pricing](https://lixiviant.ai/pricing/) or [support](https://lixiviant.ai/help/). Leave credentials and private data out of reports.

## License

MIT
