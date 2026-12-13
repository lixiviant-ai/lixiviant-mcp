# Lixiviant MCP

Browse the [Lixiviant workflow menu](https://lixiviant.ai/workflows/) from an MCP client. This local stdio server offers one read-only tool, `list_workflows`. It does not accept API keys, read local datasets, submit jobs or spend credits.

## Connect a local MCP client

Use Node.js 22 or newer with npm and a client that supports stdio. The following configuration runs the versioned package from the [GitHub release](https://github.com/lixiviant-ai/lixiviant-mcp/releases/tag/v0.1.0). The first start downloads the package and dependencies. Review the release before enabling it.

```json
{
  "mcpServers": {
    "lixiviant": {
      "command": "npx",
      "args": [
        "--yes",
        "https://github.com/lixiviant-ai/lixiviant-mcp/releases/download/v0.1.0/lixiviant-mcp-0.1.0.tgz"
      ]
    }
  }
}
```

Merge the entry into your existing client configuration and restart the client. If it asks for separate fields, enter `npx` as the command and each argument separately. On Windows, a client without shell command resolution may need the full path to `npx.cmd`.

The server needs no Lixiviant account. Leave `LIXIVIANT_API_KEY` and `LIXIVIANT_API_ORIGIN` unset. A quiet terminal is expected while the server waits for the client.

## Run from a reviewed checkout

Use Node.js 22 or newer. Run these commands from the project directory.

```sh
npm ci --ignore-scripts
npm test
```

In your client's local MCP settings, add the server using the absolute path to the compiled entry point. Replace the example path with your own. Other clients may use a different configuration format.

```json
{
  "mcpServers": {
    "lixiviant": {
      "command": "node",
      "args": ["/path/to/lixiviant-mcp/dist/stdio.js"]
    }
  }
}
```

Leave `LIXIVIANT_API_KEY` and `LIXIVIANT_API_ORIGIN` unset for this process. The launcher stops if either has a value. It waits for an MCP client on standard input, so a quiet terminal is normal.

## Browse

Ask your client to list the first five published entries and their credit prices. The equivalent arguments are `{"page_size":5}`.

| Parameter | Meaning |
| --- | --- |
| `domain` | Website module slug, matched exactly without regard to case. Use an entry from `available_domains`. |
| `query` | Case-insensitive part of an identifier or module slug. |
| `max_credits` | Inclusive maximum listed credit price, an integer of zero or more. |
| `page` | Starts at 1. An out-of-range page returns an empty list. |
| `page_size` | 1 to 25 entries. Default 20. |

Results include the number of matches, paging information, module slugs and a list of identifiers, versions, modules and indicative credit prices. The menu describes published entries. It cannot verify real-time availability or give a binding quote.

## Data and troubleshooting

A request fetches the [public Website index](https://lixiviant.ai/workflows.json) when needed. Your filters stay local. Results are cached for one minute per process. Only canonical entries are considered. A further publication check applies to the Construct module. If the index cannot be read or validated, the server returns an error and waits a minute before fetching again. It never switches to a broader feed.

For current service information, see [API documentation](https://lixiviant.ai/docs/), [pricing](https://lixiviant.ai/pricing/) and [support](https://lixiviant.ai/help/). Do not send credentials or private data in reports.

## License

MIT
