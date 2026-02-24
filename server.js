#!/usr/bin/env node
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { z } = require("zod");
const axios = require("axios");
const dotenv = require("dotenv");
const express = require("express");
const { marked } = require("marked");

// Load environment variables
dotenv.config();

// --- Freshdesk Config ---
const FRESHDESK_DOMAIN = process.env.FRESHDESK_DOMAIN; // e.g. yourcompany.freshdesk.com
const FRESHDESK_API_KEY = process.env.FRESHDESK_API_KEY;

// --- Zendesk Config ---
const ZENDESK_DOMAIN = process.env.ZENDESK_DOMAIN;     // e.g. yourcompany.zendesk.com
const ZENDESK_EMAIL = process.env.ZENDESK_EMAIL;
const ZENDESK_API_TOKEN = process.env.ZENDESK_API_TOKEN;

const PORT = process.env.PORT;

if (!FRESHDESK_DOMAIN || !FRESHDESK_API_KEY) {
    console.error("ERROR: FRESHDESK_DOMAIN and FRESHDESK_API_KEY environment variables are required");
    process.exit(1);
}

if (!ZENDESK_DOMAIN || !ZENDESK_EMAIL || !ZENDESK_API_TOKEN) {
    console.error("ERROR: ZENDESK_DOMAIN, ZENDESK_EMAIL and ZENDESK_API_TOKEN environment variables are required");
    process.exit(1);
}

// Create an MCP server
const server = new McpServer({
    name: "Helpdesk Integration Assistant",
    version: "1.0.0",
});

// ============================================================
//  API HELPERS
// ============================================================

// --- Freshdesk API Helper ---
async function callFreshdesk(endpoint, method = "GET", data = null, params = {}) {
    try {
        const url = `https://${FRESHDESK_DOMAIN}/api/v2/${endpoint}`;
        console.log(`[Freshdesk] ${method} ${url}`, params);

        const cleanParams = Object.fromEntries(
            Object.entries(params).filter(([_, v]) => v != null)
        );

        const config = {
            method,
            url,
            auth: {
                username: FRESHDESK_API_KEY,
                password: "X", // Freshdesk uses API key as username, password is ignored
            },
            headers: { "Content-Type": "application/json" },
            params: cleanParams,
            data,
        };

        const response = await axios(config);
        return response.data;
    } catch (error) {
        console.error("[Freshdesk] API Error:", error.response?.data || error.message);
        throw new Error(JSON.stringify(error.response?.data) || error.message);
    }
}

// --- Zendesk API Helper ---
async function callZendesk(endpoint, method = "GET", data = null, params = {}) {
    try {
        const url = `https://${ZENDESK_DOMAIN}/api/v2/${endpoint}`;
        console.log(`[Zendesk] ${method} ${url}`, params);

        const cleanParams = Object.fromEntries(
            Object.entries(params).filter(([_, v]) => v != null)
        );

        const config = {
            method,
            url,
            auth: {
                username: `${ZENDESK_EMAIL}/token`,
                password: ZENDESK_API_TOKEN,
            },
            headers: { "Content-Type": "application/json" },
            params: cleanParams,
            data,
        };

        const response = await axios(config);
        return response.data;
    } catch (error) {
        console.error("[Zendesk] API Error:", error.response?.data || error.message);
        throw new Error(JSON.stringify(error.response?.data) || error.message);
    }
}

// ============================================================
//  FRESHDESK BUSINESS LOGIC
// ============================================================

/**
 * Create a ticket in Freshdesk.
 * Required: email, subject, description
 * Optional: priority (1=Low,2=Medium,3=High,4=Urgent), status (2=Open,3=Pending,4=Resolved,5=Closed), type, tags
 */
async function handleFreshdeskCreateTicket({ email, name, subject, description, priority, status, type, tags }) {
    if (!email || !subject || !description) {
        throw new Error("email, subject, and description are required to create a Freshdesk ticket");
    }

    const payload = {
        email,
        name,
        subject,
        description: marked(description),
        priority: priority ?? 1,
        status: status ?? 2,
        ...(type && { type }),
        ...(tags && { tags }),
    };

    const ticket = await callFreshdesk("tickets", "POST", payload);
    return {
        status: "ticket_created",
        platform: "freshdesk",
        ticketId: ticket.id,
        ticketUrl: `https://${FRESHDESK_DOMAIN}/helpdesk/tickets/${ticket.id}`,
        data: ticket,
    };
}

/**
 * Get a single Freshdesk ticket by ID.
 */
async function handleFreshdeskGetTicket(ticketId) {
    if (!ticketId) throw new Error("ticketId is required");
    const ticket = await callFreshdesk(`tickets/${ticketId}`);
    return { status: "success", platform: "freshdesk", data: ticket };
}

/**
 * Update a Freshdesk ticket by ID.
 * Supports: subject, description, priority, status, type, tags
 */
async function handleFreshdeskUpdateTicket(ticketId, updates) {
    if (!ticketId) throw new Error("ticketId is required");
    const ticket = await callFreshdesk(`tickets/${ticketId}`, "PUT", updates);
    return { status: "ticket_updated", platform: "freshdesk", data: ticket };
}

/**
 * List Freshdesk tickets.
 * Supports: filter by email, status, priority, page
 */
async function handleFreshdeskListTickets({ email, status, priority, page }) {
    const params = {
        ...(email && { email }),
        ...(status && { status }),
        ...(priority && { priority }),
        page: page ?? 1,
        per_page: 30,
    };
    const tickets = await callFreshdesk("tickets", "GET", null, params);
    return { status: "success", platform: "freshdesk", count: tickets.length, data: tickets };
}

/**
 * Add a note/reply to a Freshdesk ticket.
 * isPrivate: true = private note, false = public reply
 */
async function handleFreshdeskAddNote(ticketId, { body, isPrivate }) {
    if (!ticketId || !body) throw new Error("ticketId and body are required");
    const note = await callFreshdesk(`tickets/${ticketId}/notes`, "POST", {
        body,
        private: isPrivate ?? true,
    });
    return { status: "note_added", platform: "freshdesk", data: note };
}

// ============================================================
//  ZENDESK BUSINESS LOGIC
// ============================================================

/**
 * Create a ticket in Zendesk.
 * Required: subject, description (comment body), requester email
 * Optional: priority (urgent/high/normal/low), status (new/open/pending/solved/closed), type, tags
 */
async function handleZendeskCreateTicket({ requesterEmail, requesterName, subject, description, priority, status, type, tags }) {
    if (!requesterEmail || !subject || !description) {
        throw new Error("requesterEmail, subject, and description are required to create a Zendesk ticket");
    }

    const payload = {
        ticket: {
            subject,
            comment: {
                body: description,
                html_body: marked(description)
            },
            requester: { email: requesterEmail, name: requesterName },
            priority: priority ?? "normal",
            status: status ?? "new",
            ...(type && { type }),
            ...(tags && { tags }),
        },
    };

    const response = await callZendesk("tickets.json", "POST", payload);
    const ticket = response.ticket;
    return {
        status: "ticket_created",
        platform: "zendesk",
        ticketId: ticket.id,
        ticketUrl: `https://${ZENDESK_DOMAIN}/agent/tickets/${ticket.id}`,
        data: ticket,
    };
}

/**
 * Get a single Zendesk ticket by ID.
 */
async function handleZendeskGetTicket(ticketId) {
    if (!ticketId) throw new Error("ticketId is required");
    const response = await callZendesk(`tickets/${ticketId}.json`);
    return { status: "success", platform: "zendesk", data: response.ticket };
}

/**
 * Update a Zendesk ticket by ID.
 * Supports: subject, status, priority, type, tags, comment
 */
async function handleZendeskUpdateTicket(ticketId, updates) {
    if (!ticketId) throw new Error("ticketId is required");
    const payload = { ticket: updates };
    const response = await callZendesk(`tickets/${ticketId}.json`, "PUT", payload);
    return { status: "ticket_updated", platform: "zendesk", data: response.ticket };
}

/**
 * List Zendesk tickets.
 * Supports: query string (Zendesk search syntax), page
 */
async function handleZendeskListTickets({ query, page }) {
    const params = {
        query: query ?? "type:ticket",
        page: page ?? 1,
        per_page: 30,
    };
    const response = await callZendesk("search.json", "GET", null, params);
    return { status: "success", platform: "zendesk", count: response.count, data: response.results };
}

/**
 * Add a note/comment to a Zendesk ticket.
 * isPublic: true = public reply, false = internal note
 */
async function handleZendeskAddNote(ticketId, { body, isPublic }) {
    if (!ticketId || !body) throw new Error("ticketId and body are required");
    const payload = {
        ticket: {
            comment: {
                body,
                public: isPublic ?? false,
            },
        },
    };
    const response = await callZendesk(`tickets/${ticketId}.json`, "PUT", payload);
    return { status: "note_added", platform: "zendesk", data: response.ticket };
}

// ============================================================
//  MCP TOOL DEFINITIONS — FRESHDESK
// ============================================================

server.tool(
    "freshdesk_create_ticket",
    "Create a new support ticket in Freshdesk.",
    {
        email: z.string().email().describe("Requester email address"),
        name: z.string().optional().describe("Requester full name"),
        subject: z.string().describe("Ticket subject"),
        description: z.string().describe("Ticket description / body"),
        priority: z.number().min(1).max(4).optional().describe("Priority: 1=Low, 2=Medium, 3=High, 4=Urgent"),
        status: z.number().optional().describe("Status: 2=Open, 3=Pending, 4=Resolved, 5=Closed"),
        type: z.string().optional().describe("Ticket type (e.g. Question, Incident, Problem, Feature Request)"),
        tags: z.array(z.string()).optional().describe("List of tags to attach"),
    },
    async (params) => {
        try {
            const result = await handleFreshdeskCreateTicket(params);
            return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
            return { content: [{ type: "text", text: `Error: ${error.message}` }], isError: true };
        }
    }
);

server.tool(
    "freshdesk_get_ticket",
    "Fetch details of a specific Freshdesk ticket by ID.",
    {
        ticketId: z.number().describe("Freshdesk ticket ID"),
    },
    async ({ ticketId }) => {
        try {
            const result = await handleFreshdeskGetTicket(ticketId);
            return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
            return { content: [{ type: "text", text: `Error: ${error.message}` }], isError: true };
        }
    }
);

server.tool(
    "freshdesk_update_ticket",
    "Update an existing Freshdesk ticket.",
    {
        ticketId: z.number().describe("Freshdesk ticket ID to update"),
        subject: z.string().optional().describe("New subject"),
        description: z.string().optional().describe("New description"),
        priority: z.number().min(1).max(4).optional().describe("Priority: 1=Low, 2=Medium, 3=High, 4=Urgent"),
        status: z.number().optional().describe("Status: 2=Open, 3=Pending, 4=Resolved, 5=Closed"),
        type: z.string().optional().describe("Ticket type"),
        tags: z.array(z.string()).optional().describe("Tags to set on the ticket"),
    },
    async ({ ticketId, ...updates }) => {
        try {
            const result = await handleFreshdeskUpdateTicket(ticketId, updates);
            return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
            return { content: [{ type: "text", text: `Error: ${error.message}` }], isError: true };
        }
    }
);

server.tool(
    "freshdesk_list_tickets",
    "List Freshdesk tickets with optional filters.",
    {
        email: z.string().email().optional().describe("Filter by requester email"),
        status: z.number().optional().describe("Filter by status code"),
        priority: z.number().optional().describe("Filter by priority code"),
        page: z.number().optional().describe("Page number (default: 1)"),
    },
    async (params) => {
        try {
            const result = await handleFreshdeskListTickets(params);
            return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
            return { content: [{ type: "text", text: `Error: ${error.message}` }], isError: true };
        }
    }
);

server.tool(
    "freshdesk_add_note",
    "Add a private note or public reply to a Freshdesk ticket.",
    {
        ticketId: z.number().describe("Freshdesk ticket ID"),
        body: z.string().describe("Note content (HTML supported)"),
        isPrivate: z.boolean().optional().describe("true = private note (default), false = public reply"),
    },
    async ({ ticketId, body, isPrivate }) => {
        try {
            const result = await handleFreshdeskAddNote(ticketId, { body, isPrivate });
            return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
            return { content: [{ type: "text", text: `Error: ${error.message}` }], isError: true };
        }
    }
);

// ============================================================
//  MCP TOOL DEFINITIONS — ZENDESK
// ============================================================

server.tool(
    "zendesk_create_ticket",
    "Create a new support ticket in Zendesk.",
    {
        requesterEmail: z.string().email().describe("Requester email address"),
        requesterName: z.string().optional().describe("Requester full name"),
        subject: z.string().describe("Ticket subject"),
        description: z.string().describe("Ticket description / initial comment body"),
        priority: z.enum(["urgent", "high", "normal", "low"]).optional().describe("Priority level"),
        status: z.enum(["new", "open", "pending", "solved", "closed"]).optional().describe("Ticket status"),
        type: z.enum(["problem", "incident", "question", "task"]).optional().describe("Ticket type"),
        tags: z.array(z.string()).optional().describe("List of tags to attach"),
    },
    async (params) => {
        try {
            const result = await handleZendeskCreateTicket(params);
            return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
            return { content: [{ type: "text", text: `Error: ${error.message}` }], isError: true };
        }
    }
);

server.tool(
    "zendesk_get_ticket",
    "Fetch details of a specific Zendesk ticket by ID.",
    {
        ticketId: z.number().describe("Zendesk ticket ID"),
    },
    async ({ ticketId }) => {
        try {
            const result = await handleZendeskGetTicket(ticketId);
            return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
            return { content: [{ type: "text", text: `Error: ${error.message}` }], isError: true };
        }
    }
);

server.tool(
    "zendesk_update_ticket",
    "Update an existing Zendesk ticket.",
    {
        ticketId: z.number().describe("Zendesk ticket ID to update"),
        subject: z.string().optional().describe("New subject"),
        priority: z.enum(["urgent", "high", "normal", "low"]).optional().describe("Priority level"),
        status: z.enum(["new", "open", "pending", "solved", "closed"]).optional().describe("New status"),
        type: z.enum(["problem", "incident", "question", "task"]).optional().describe("Ticket type"),
        tags: z.array(z.string()).optional().describe("Tags to set on the ticket"),
    },
    async ({ ticketId, ...updates }) => {
        try {
            const result = await handleZendeskUpdateTicket(ticketId, updates);
            return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
            return { content: [{ type: "text", text: `Error: ${error.message}` }], isError: true };
        }
    }
);

server.tool(
    "zendesk_list_tickets",
    "Search and list Zendesk tickets using Zendesk search query syntax.",
    {
        query: z.string().optional().describe("Zendesk search query (e.g. 'status:open assignee:me'). Default: all tickets."),
        page: z.number().optional().describe("Page number (default: 1)"),
    },
    async (params) => {
        try {
            const result = await handleZendeskListTickets(params);
            return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
            return { content: [{ type: "text", text: `Error: ${error.message}` }], isError: true };
        }
    }
);

server.tool(
    "zendesk_add_note",
    "Add an internal note or public reply to a Zendesk ticket.",
    {
        ticketId: z.number().describe("Zendesk ticket ID"),
        body: z.string().describe("Comment / note content"),
        isPublic: z.boolean().optional().describe("true = public reply, false = internal note (default)"),
    },
    async ({ ticketId, body, isPublic }) => {
        try {
            const result = await handleZendeskAddNote(ticketId, { body, isPublic });
            return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
            return { content: [{ type: "text", text: `Error: ${error.message}` }], isError: true };
        }
    }
);

// ============================================================
//  EXPRESS SERVER
// ============================================================

const app = express();
app.use(express.json());

// MCP Endpoint
app.post("/mcp", async (req, res) => {
    try {
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => {
            console.log("Request closed");
            transport.close();
            server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
    } catch (error) {
        console.error("Error handling MCP request:", error);
        if (!res.headersSent) {
            res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
        }
    }
});

// 405 for GET /mcp
app.get("/mcp", (req, res) =>
    res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null })
);

// ============================================================
//  REST ENDPOINTS (mirror of MCP tools for direct HTTP use)
// ============================================================

// --- Freshdesk REST ---

// POST /freshdesk/tickets
app.post("/freshdesk/tickets", async (req, res) => {
    try { res.json(await handleFreshdeskCreateTicket(req.body)); }
    catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /freshdesk/tickets/:id
app.get("/freshdesk/tickets/:id", async (req, res) => {
    try { res.json(await handleFreshdeskGetTicket(Number(req.params.id))); }
    catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /freshdesk/tickets/:id
app.put("/freshdesk/tickets/:id", async (req, res) => {
    try { res.json(await handleFreshdeskUpdateTicket(Number(req.params.id), req.body)); }
    catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /freshdesk/tickets?email=...&status=...&priority=...&page=...
app.get("/freshdesk/tickets", async (req, res) => {
    try { res.json(await handleFreshdeskListTickets(req.query)); }
    catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /freshdesk/tickets/:id/notes
app.post("/freshdesk/tickets/:id/notes", async (req, res) => {
    try { res.json(await handleFreshdeskAddNote(Number(req.params.id), req.body)); }
    catch (e) { res.status(500).json({ error: e.message }); }
});

// --- Zendesk REST ---

// POST /zendesk/tickets
app.post("/zendesk/tickets", async (req, res) => {
    try { res.json(await handleZendeskCreateTicket(req.body)); }
    catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /zendesk/tickets/:id
app.get("/zendesk/tickets/:id", async (req, res) => {
    try { res.json(await handleZendeskGetTicket(Number(req.params.id))); }
    catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /zendesk/tickets/:id
app.put("/zendesk/tickets/:id", async (req, res) => {
    try { res.json(await handleZendeskUpdateTicket(Number(req.params.id), req.body)); }
    catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /zendesk/tickets?query=...&page=...
app.get("/zendesk/tickets", async (req, res) => {
    try { res.json(await handleZendeskListTickets(req.query)); }
    catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /zendesk/tickets/:id/notes
app.post("/zendesk/tickets/:id/notes", async (req, res) => {
    try { res.json(await handleZendeskAddNote(Number(req.params.id), req.body)); }
    catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================
//  START
// ============================================================

app.listen(PORT, "0.0.0.0", () => {
    console.log(`Helpdesk MCP server running on port ${PORT}`);
});