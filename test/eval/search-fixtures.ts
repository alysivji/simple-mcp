import { type SearchCandidate, type ToolDocument, toToolDocument } from "../../src/search/index.js";

export type EvalCategory =
  | "exact_tool_name"
  | "multi_word_task"
  | "synonyms"
  | "similar_tools"
  | "ambiguous_query"
  | "cross_server"
  | "server_specific"
  | "parameter_metadata"
  | "no_match";

export type EvalCase = {
  id: string;
  category: EvalCategory;
  query: string;
  server?: string;
  /** Acceptable tool IDs ("<server>.<tool>"). Empty array means a no-match query. */
  expected: string[];
};

const EVAL_CANDIDATES: SearchCandidate[] = [
  // Chrome DevTools MCP
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation and web page inspection via Chrome DevTools",
    usage: "Call chrome.list_pages before selecting or closing a page.",
    tool: {
      name: "new_page",
      description: "Creates a new browser page and optionally navigates to a URL.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "URL to load in the new page" },
          timeout: { type: "number", description: "Navigation timeout in milliseconds" },
        },
      },
    },
  },
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation and web page inspection via Chrome DevTools",
    tool: {
      name: "navigate_page",
      description: "Navigates the currently selected page to a URL or reloads it.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "Target URL to navigate to" },
          ignoreCache: { type: "boolean", description: "Bypass browser cache on reload" },
        },
      },
    },
  },
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation and web page inspection via Chrome DevTools",
    tool: {
      name: "list_pages",
      description: "Get a list of pages currently open in the browser.",
      inputSchema: { type: "object", properties: {} },
    },
  },
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation and web page inspection via Chrome DevTools",
    tool: {
      name: "close_page",
      description: "Closes a browser page by its index. The last open page cannot be closed.",
      inputSchema: {
        type: "object",
        properties: {
          pageIdx: { type: "integer", description: "Index of the page to close" },
        },
        required: ["pageIdx"],
      },
    },
  },
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation and web page inspection via Chrome DevTools",
    tool: {
      name: "select_page",
      description: "Select a browser page as the active context for future tool calls.",
      inputSchema: {
        type: "object",
        properties: {
          pageIdx: { type: "integer", description: "Index of the page to select" },
        },
        required: ["pageIdx"],
      },
    },
  },
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation and web page inspection via Chrome DevTools",
    tool: {
      name: "take_screenshot",
      description: "Take a screenshot of the current page or a specific element.",
      inputSchema: {
        type: "object",
        properties: {
          fullPage: { type: "boolean", description: "Capture the full scrollable page" },
          format: { type: "string", description: "Image format such as png or jpeg" },
          uid: { type: "string", description: "Element unique identifier to capture" },
        },
      },
    },
  },
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation and web page inspection via Chrome DevTools",
    tool: {
      name: "click",
      description: "Clicks on the provided element on the current page.",
      inputSchema: {
        type: "object",
        properties: {
          uid: { type: "string", description: "Element unique identifier to click" },
          dblClick: { type: "boolean", description: "Whether to double click the element" },
        },
        required: ["uid"],
      },
    },
  },
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation and web page inspection via Chrome DevTools",
    tool: {
      name: "fill",
      description: "Type text into an input field, textarea, or select an option.",
      inputSchema: {
        type: "object",
        properties: {
          uid: { type: "string", description: "Form field element identifier" },
          value: { type: "string", description: "Text value to enter into the input" },
        },
        required: ["uid", "value"],
      },
    },
  },
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation and web page inspection via Chrome DevTools",
    tool: {
      name: "list_network_requests",
      description: "List HTTP network requests made by the currently selected page.",
      inputSchema: {
        type: "object",
        properties: {
          resourceTypes: {
            type: "array",
            description: "Filter requests by resource type such as fetch, xhr, or document",
            items: { type: "string" },
          },
          includePreservedRequests: {
            type: "boolean",
            description: "Include preserved network requests from previous navigations",
          },
        },
      },
    },
  },
  {
    server: "chrome",
    profile: "headless",
    serverDescription: "Browser automation and web page inspection via Chrome DevTools",
    tool: {
      name: "list_console_messages",
      description: "List console messages and JavaScript errors from the selected page.",
      inputSchema: {
        type: "object",
        properties: {
          types: {
            type: "array",
            description: "Filter console messages by severity such as error or warn",
            items: { type: "string" },
          },
        },
      },
    },
  },

  // GitHub MCP
  {
    server: "github",
    profile: "default",
    serverDescription: "GitHub repositories, issues, pull requests, and code search",
    tool: {
      name: "create_issue",
      description: "Create a new issue in a GitHub repository.",
      inputSchema: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner" },
          repo: { type: "string", description: "Repository name" },
          title: { type: "string", description: "Issue title" },
          body: { type: "string", description: "Markdown issue description" },
          labels: {
            type: "array",
            description: "Labels to apply to the issue",
            items: { type: "string" },
          },
        },
        required: ["owner", "repo", "title"],
      },
    },
  },
  {
    server: "github",
    profile: "default",
    serverDescription: "GitHub repositories, issues, pull requests, and code search",
    tool: {
      name: "list_issues",
      description: "List issues in a GitHub repository with optional state and label filters.",
      inputSchema: {
        type: "object",
        properties: {
          owner: { type: "string" },
          repo: { type: "string" },
          state: { type: "string", description: "Filter by open, closed, or all" },
        },
        required: ["owner", "repo"],
      },
    },
  },
  {
    server: "github",
    profile: "default",
    serverDescription: "GitHub repositories, issues, pull requests, and code search",
    tool: {
      name: "create_pull_request",
      description: "Open a new pull request between two branches in a GitHub repository.",
      inputSchema: {
        type: "object",
        properties: {
          owner: { type: "string" },
          repo: { type: "string" },
          title: { type: "string", description: "Pull request title" },
          head: { type: "string", description: "Source branch name" },
          base: { type: "string", description: "Target base branch name" },
          draft: { type: "boolean", description: "Create as a draft pull request" },
          reviewers: {
            type: "array",
            description: "GitHub usernames requested for review",
            items: { type: "string" },
          },
        },
        required: ["owner", "repo", "title", "head", "base"],
      },
    },
  },
  {
    server: "github",
    profile: "default",
    serverDescription: "GitHub repositories, issues, pull requests, and code search",
    tool: {
      name: "list_pull_requests",
      description: "List pull requests in a GitHub repository.",
      inputSchema: {
        type: "object",
        properties: {
          owner: { type: "string" },
          repo: { type: "string" },
          state: { type: "string", description: "Filter by open, closed, or all" },
        },
        required: ["owner", "repo"],
      },
    },
  },
  {
    server: "github",
    profile: "default",
    serverDescription: "GitHub repositories, issues, pull requests, and code search",
    tool: {
      name: "merge_pull_request",
      description: "Merge an approved pull request into its base branch.",
      inputSchema: {
        type: "object",
        properties: {
          owner: { type: "string" },
          repo: { type: "string" },
          pull_number: { type: "integer", description: "Pull request number" },
          merge_method: { type: "string", description: "merge, squash, or rebase" },
        },
        required: ["owner", "repo", "pull_number"],
      },
    },
  },
  {
    server: "github",
    profile: "default",
    serverDescription: "GitHub repositories, issues, pull requests, and code search",
    tool: {
      name: "search_code",
      description: "Search source code across GitHub repositories.",
      inputSchema: {
        type: "object",
        properties: {
          q: { type: "string", description: "Code search query" },
        },
        required: ["q"],
      },
    },
  },
  {
    server: "github",
    profile: "default",
    serverDescription: "GitHub repositories, issues, pull requests, and code search",
    tool: {
      name: "get_file_contents",
      description: "Read the contents of a file or directory from a GitHub repository.",
      inputSchema: {
        type: "object",
        properties: {
          owner: { type: "string" },
          repo: { type: "string" },
          path: { type: "string", description: "File path within the repository" },
          ref: { type: "string", description: "Git branch, tag, or commit SHA" },
        },
        required: ["owner", "repo", "path"],
      },
    },
  },

  // Postgres MCP
  {
    server: "postgres",
    profile: "readonly",
    serverDescription: "PostgreSQL database inspection and read-only SQL queries",
    tool: {
      name: "query",
      description: "Execute a read-only SQL SELECT query against the database.",
      inputSchema: {
        type: "object",
        properties: {
          sql: { type: "string", description: "SQL statement to execute" },
        },
        required: ["sql"],
      },
    },
  },
  {
    server: "postgres",
    profile: "readonly",
    serverDescription: "PostgreSQL database inspection and read-only SQL queries",
    tool: {
      name: "list_tables",
      description: "List all tables in a PostgreSQL schema.",
      inputSchema: {
        type: "object",
        properties: {
          schema: { type: "string", description: "Database schema name, default public" },
        },
      },
    },
  },
  {
    server: "postgres",
    profile: "readonly",
    serverDescription: "PostgreSQL database inspection and read-only SQL queries",
    tool: {
      name: "describe_table",
      description: "Inspect columns, types, indexes, and constraints of a database table.",
      inputSchema: {
        type: "object",
        properties: {
          table: { type: "string", description: "Table name to inspect" },
        },
        required: ["table"],
      },
    },
  },
  {
    server: "postgres",
    profile: "readonly",
    serverDescription: "PostgreSQL database inspection and read-only SQL queries",
    tool: {
      name: "explain_query",
      description: "Show the PostgreSQL query execution plan for a SQL statement.",
      inputSchema: {
        type: "object",
        properties: {
          sql: { type: "string", description: "SQL query to explain" },
          options: {
            type: "object",
            description: "EXPLAIN options",
            properties: {
              analyze: { type: "boolean", description: "Run the query and show actual timings" },
              buffers: { type: "boolean", description: "Include shared buffer usage statistics" },
            },
          },
        },
        required: ["sql"],
      },
    },
  },

  // Slack MCP
  {
    server: "slack",
    profile: "workspace",
    serverDescription: "Slack channels, messages, and thread conversations",
    tool: {
      name: "list_channels",
      description: "List public and private channels in the Slack workspace.",
      inputSchema: {
        type: "object",
        properties: {
          types: { type: "string", description: "Comma-separated channel types" },
        },
      },
    },
  },
  {
    server: "slack",
    profile: "workspace",
    serverDescription: "Slack channels, messages, and thread conversations",
    tool: {
      name: "post_message",
      description: "Send a message to a Slack channel or reply to an existing thread.",
      inputSchema: {
        type: "object",
        properties: {
          channel_id: { type: "string", description: "Target Slack channel ID" },
          text: { type: "string", description: "Message text to post" },
          thread_ts: { type: "string", description: "Parent thread timestamp for replies" },
        },
        required: ["channel_id", "text"],
      },
    },
  },
  {
    server: "slack",
    profile: "workspace",
    serverDescription: "Slack channels, messages, and thread conversations",
    tool: {
      name: "search_messages",
      description: "Search Slack message history across channels and direct messages.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search keywords or Slack modifiers" },
        },
        required: ["query"],
      },
    },
  },
  {
    server: "slack",
    profile: "workspace",
    serverDescription: "Slack channels, messages, and thread conversations",
    tool: {
      name: "get_thread_replies",
      description: "Fetch all replies in a Slack message thread.",
      inputSchema: {
        type: "object",
        properties: {
          channel_id: { type: "string" },
          thread_ts: { type: "string", description: "Timestamp of the parent message" },
        },
        required: ["channel_id", "thread_ts"],
      },
    },
  },

  // Tilt MCP
  {
    server: "tilt",
    profile: "local",
    serverDescription: "Local dev environment: service status and logs",
    tool: {
      name: "tilt_get_resources",
      description: "List Tilt resources and their current build and runtime status.",
      inputSchema: { type: "object", properties: {} },
    },
  },
  {
    server: "tilt",
    profile: "local",
    serverDescription: "Local dev environment: service status and logs",
    tool: {
      name: "tilt_logs",
      description: "Fetch stdout and stderr logs for a Tilt resource.",
      inputSchema: {
        type: "object",
        properties: {
          resource: { type: "string", description: "Name of the Tilt resource" },
          tail: { type: "integer", description: "Number of trailing log lines" },
        },
      },
    },
  },
  {
    server: "tilt",
    profile: "local",
    serverDescription: "Local dev environment: service status and logs",
    tool: {
      name: "tilt_trigger",
      description: "Manually trigger an update or rebuild for a Tilt resource.",
      inputSchema: {
        type: "object",
        properties: {
          resource: { type: "string", description: "Name of the Tilt resource to rebuild" },
        },
        required: ["resource"],
      },
    },
  },

  // Local Filesystem MCP
  {
    server: "fs",
    profile: "workspace",
    serverDescription: "Local filesystem reading, writing, and directory search",
    tool: {
      name: "read_file",
      description: "Read the text contents of a local file from disk.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Absolute or workspace-relative file path" },
        },
        required: ["path"],
      },
    },
  },
  {
    server: "fs",
    profile: "workspace",
    serverDescription: "Local filesystem reading, writing, and directory search",
    tool: {
      name: "write_file",
      description: "Create or overwrite a local file on disk.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Target file path on disk" },
          content: { type: "string", description: "File contents to write" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    server: "fs",
    profile: "workspace",
    serverDescription: "Local filesystem reading, writing, and directory search",
    tool: {
      name: "search_files",
      description: "Search local files matching a glob pattern or text query.",
      inputSchema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern to match filenames" },
        },
        required: ["pattern"],
      },
    },
  },
];

export const EVAL_DOCUMENTS: ToolDocument[] = EVAL_CANDIDATES.map(toToolDocument);

export const EVAL_CASES: EvalCase[] = [
  // Exact tool names
  {
    id: "exact-namespaced-chrome",
    category: "exact_tool_name",
    query: "chrome.new_page",
    expected: ["chrome.new_page"],
  },
  {
    id: "exact-namespaced-tilt",
    category: "exact_tool_name",
    query: "tilt.tilt_logs",
    expected: ["tilt.tilt_logs"],
  },
  {
    id: "exact-namespaced-github",
    category: "exact_tool_name",
    query: "github.create_pull_request",
    expected: ["github.create_pull_request"],
  },
  {
    id: "exact-unqualified-list-pages",
    category: "exact_tool_name",
    query: "list_pages",
    expected: ["chrome.list_pages"],
  },

  // Multi-word task descriptions
  {
    id: "task-open-web-page",
    category: "multi_word_task",
    query: "open a web page",
    expected: ["chrome.new_page", "chrome.navigate_page"],
  },
  {
    id: "task-tilt-status",
    category: "multi_word_task",
    query: "check tilt service status",
    expected: ["tilt.tilt_get_resources"],
  },
  {
    id: "task-explain-sql",
    category: "multi_word_task",
    query: "show sql query execution plan",
    expected: ["postgres.explain_query"],
  },
  {
    id: "task-slack-reply",
    category: "multi_word_task",
    query: "post a reply in a slack thread",
    expected: ["slack.post_message"],
  },
  {
    id: "task-browser-network",
    category: "multi_word_task",
    query: "inspect http network requests in browser",
    expected: ["chrome.list_network_requests"],
  },
  {
    id: "task-describe-table",
    category: "multi_word_task",
    query: "inspect columns and indexes of a database table",
    expected: ["postgres.describe_table"],
  },

  // Synonyms
  {
    id: "syn-capture-image",
    category: "synonyms",
    query: "capture image of web page",
    expected: ["chrome.take_screenshot"],
  },
  {
    id: "syn-remove-tab",
    category: "synonyms",
    query: "remove open tab",
    expected: ["chrome.close_page"],
  },
  {
    id: "syn-console-output",
    category: "synonyms",
    query: "show console output",
    expected: ["chrome.list_console_messages"],
  },
  {
    id: "syn-type-form",
    category: "synonyms",
    query: "type text into form input",
    expected: ["chrome.fill"],
  },

  // Similar tools with different capabilities
  {
    id: "sim-list-prs",
    category: "similar_tools",
    query: "list open pull requests",
    expected: ["github.list_pull_requests"],
  },
  {
    id: "sim-merge-pr",
    category: "similar_tools",
    query: "merge approved pull request",
    expected: ["github.merge_pull_request"],
  },
  {
    id: "sim-read-github-file",
    category: "similar_tools",
    query: "read file from github repository",
    expected: ["github.get_file_contents"],
  },
  {
    id: "sim-read-local-file",
    category: "similar_tools",
    query: "read local file from disk",
    expected: ["fs.read_file"],
  },

  // Ambiguous queries
  {
    id: "ambig-search",
    category: "ambiguous_query",
    query: "search",
    expected: ["github.search_code", "slack.search_messages", "fs.search_files"],
  },
  {
    id: "ambig-logs",
    category: "ambiguous_query",
    query: "logs",
    expected: ["tilt.tilt_logs", "chrome.list_console_messages"],
  },

  // Cross-server searches
  {
    id: "cross-list-tables-channels",
    category: "cross_server",
    query: "list tables",
    expected: ["postgres.list_tables"],
  },
  {
    id: "cross-service-logs",
    category: "cross_server",
    query: "service logs",
    expected: ["tilt.tilt_logs"],
  },

  // Server-specific searches
  {
    id: "srv-slack-search",
    category: "server_specific",
    query: "search",
    server: "slack",
    expected: ["slack.search_messages"],
  },
  {
    id: "srv-github-search",
    category: "server_specific",
    query: "search",
    server: "github",
    expected: ["github.search_code"],
  },
  {
    id: "srv-fs-read",
    category: "server_specific",
    query: "read",
    server: "fs",
    expected: ["fs.read_file"],
  },
  {
    id: "srv-postgres-list",
    category: "server_specific",
    query: "list",
    server: "postgres",
    expected: ["postgres.list_tables"],
  },

  // Input-schema parameter metadata (including nested properties)
  {
    id: "param-explain-buffers",
    category: "parameter_metadata",
    query: "shared buffer usage analyze",
    expected: ["postgres.explain_query"],
  },
  {
    id: "param-pr-reviewers",
    category: "parameter_metadata",
    query: "draft pull request reviewers",
    expected: ["github.create_pull_request"],
  },
  {
    id: "param-network-resource-types",
    category: "parameter_metadata",
    query: "filter by resourceTypes fetch xhr",
    expected: ["chrome.list_network_requests"],
  },

  // No-match queries
  {
    id: "nomatch-gibberish",
    category: "no_match",
    query: "xyzzy frobnicate quux",
    expected: [],
  },
  {
    id: "nomatch-unrelated-domain",
    category: "no_match",
    query: "deploy kubernetes helm chart",
    expected: [],
  },
  {
    id: "nomatch-wrong-server",
    category: "no_match",
    query: "screenshot",
    server: "postgres",
    expected: [],
  },
];
