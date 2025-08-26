/**
 * SuperOps Ticket API Server
 * ---------------------------------
 * Exposes a POST /api/tickets endpoint that:
 *  1) Accepts { email, subject, description?, priority?, ticketType?, status?, source? }
 *  2) Looks up the SuperOps clientId and userId by requester email using paginated APIs
 *  3) Creates a ticket via the createTicket GraphQL mutation
 *
 * Environment variables (place in .env):
 *   PORT=3000
 *   SUPEROPS_API_KEY=your_api_key_here
 *   SUPEROPS_SUBDOMAIN=pixamatetech
 *   SUPEROPS_PAGE_SIZE=100
 *
 * package.json (create this manually):
 * {
 *   "name": "superops-ticket-api",
 *   "version": "1.0.0",
 *   "type": "module",
 *   "main": "server.js",
 *   "scripts": { "start": "node server.js" },
 *   "dependencies": {
 *     "axios": "^1.7.2",
 *     "dotenv": "^16.4.5",
 *     "express": "^4.19.2"
 *   }
 * }
 */

import express from 'express';
import axios from 'axios';
import dotenv from 'dotenv';

dotenv.config();

const app = express();
app.use(express.json());

app.use(express.static("public"));


const SUPEROPS_ENDPOINT = 'https://api.superops.ai/msp';
const SUPEROPS_API_KEY = process.env.SUPEROPS_API_KEY;
const SUPEROPS_SUBDOMAIN = process.env.SUPEROPS_SUBDOMAIN; // e.g., pixamatetech
const PAGE_SIZE = parseInt(process.env.SUPEROPS_PAGE_SIZE || '100', 10);

if (!SUPEROPS_API_KEY || !SUPEROPS_SUBDOMAIN) {
  console.error('Missing required env vars: SUPEROPS_API_KEY and/or SUPEROPS_SUBDOMAIN');
  process.exit(1);
}

// -------------- GraphQL documents --------------
const QUERY_GET_CLIENT_LIST = `
  query getClientList($input: ListInfoInput!) {
    getClientList(input: $input) {
      clients {
        accountId
        name
        emailDomains
        stage
        status
      }
      listInfo { page pageSize hasMore totalCount }
    }
  }
`;

const QUERY_GET_CLIENT_USER_LIST = `
  query getClientUserList($input: GetClientUserListInput!) {
    getClientUserList(input: $input) {
      userList {
        userId
        firstName
        lastName
        name
        email
        client
        role
        site
      }
      listInfo { page pageSize hasMore totalCount }
    }
  }
`;

const MUTATION_CREATE_TICKET = `
  mutation createTicket($input: CreateTicketInput!) {
    createTicket(input: $input) {
      ticketId
      subject
      status
      priority
      ticketType
      category
      client
      requester
    }
  }
`;

// -------------- SuperOps API helper --------------
async function superOpsGraphQL({ query, variables }) {
  const headers = {
    'Authorization': `Bearer ${SUPEROPS_API_KEY}`,
    'CustomerSubDomain': SUPEROPS_SUBDOMAIN,
    'Content-Type': 'application/json'
  };

  const { data } = await axios.post(
    SUPEROPS_ENDPOINT,
    { query, variables },
    { headers, timeout: 30000 }
  );

  if (data.errors) {
    const msg = data.errors.map(e => e.message).join('; ');
    throw new Error(`SuperOps GraphQL error: ${msg}`);
  }
  return data.data;
}

// -------------- Pagination helpers --------------
async function* paginateClients() {
  let page = 1;
  while (true) {
    const res = await superOpsGraphQL({
      query: QUERY_GET_CLIENT_LIST,
      variables: { input: { page, pageSize: PAGE_SIZE } }
    });

    const { clients, listInfo } = res.getClientList;
    for (const c of clients) yield c;

    if (!listInfo?.hasMore) break; // hasMore is a boolean flag
    page += 1;
  }
}

async function* paginateClientUsers(clientId) {
  let page = 1;
  while (true) {
    const res = await superOpsGraphQL({
      query: QUERY_GET_CLIENT_USER_LIST,
      variables: { input: { clientId: String(clientId), listInfo: { page, pageSize: PAGE_SIZE } } }
    });

    const { userList, listInfo } = res.getClientUserList;
    for (const u of userList) yield u;

    if (!listInfo?.hasMore) break; // stop when hasMore is false
    page += 1;
  }
}

// -------------- Lookup by email --------------
async function findRequesterByEmail(email) {
  const target = String(email).trim().toLowerCase();
  if (!target) throw new Error('Email is required');

  for await (const client of paginateClients()) {
    // Optional micro-optimization: skip clients whose emailDomains do not match email's domain
    try {
      for await (const user of paginateClientUsers(client.accountId)) {
        if (String(user.email).toLowerCase() === target) {
          return { clientId: client.accountId, userId: user.userId, client, user };
        }
      }
    } catch (err) {
      // Continue to next client on user-list failure, but log for diagnostics
      console.warn(`Failed to fetch users for client ${client.accountId}:`, err.message);
    }
  }

  return null;
}

// -------------- Ticket creation --------------
async function createTicket({ subject, description, priority = 'Medium', ticketType = 'INCIDENT', status = 'Open', source = 'FORM', clientId, userId }) {
  const variables = {
    input: {
      subject,
      description,
      client: { accountId: String(clientId) },
      requester: { userId: String(userId) },
      ticketType,
      status,
      source,
      priority
    }
  };

  const data = await superOpsGraphQL({ query: MUTATION_CREATE_TICKET, variables });
  return data.createTicket;
}

// -------------- Routes --------------
app.post('/api/tickets', async (req, res) => {
  try {
    const { email, subject, description, priority, ticketType, status, source } = req.body || {};

    if (!email || !subject) {
      return res.status(400).json({ error: 'email and subject are required' });
    }

    // 1) Lookup requester
    const match = await findRequesterByEmail(email);
    if (!match) {
      return res.status(404).json({ error: 'Requester not found by email', email });
    }

    // 2) Create ticket
    const ticket = await createTicket({
      subject,
      description,
      priority,
      ticketType,
      status,
      source,
      clientId: match.clientId,
      userId: match.userId
    });

    return res.status(201).json({
      message: 'Ticket created',
      ticket,
      matchedClient: { accountId: match.clientId, name: match.client?.name },
      requester: { userId: match.userId, name: match.user?.name, email }
    });
  } catch (err) {
    console.error(err);
    const status = err?.response?.status || 500;
    return res.status(status).json({ error: err.message || 'Internal Server Error' });
  }
});

// Healthcheck
app.get('/health', (_req, res) => res.json({ ok: true }));

const PORT = parseInt(process.env.PORT || '3000', 10);
app.listen(PORT, () => console.log(`SuperOps Ticket API listening on :${PORT}`));
