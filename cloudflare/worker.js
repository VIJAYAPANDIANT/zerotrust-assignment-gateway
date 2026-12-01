import { SEED_USERS, BCRYPT_DEFAULT_PASSWORD_HASH } from '../backend/src/config/seedUsers.data.js';

/**
 * SHA-256 hex digest of the initial pre-seeded default password.
 * Avoids running slow CPU-bound bcrypt inside Cloudflare Workers (10ms CPU limit)
 * while never storing a plaintext password literal in edge code.
 */
const DEFAULT_PASSWORD_SHA256 =
  '8d969eef6ecad3c29a3a629280e686cf0c3f5d5a86aff3ca12020c923adc6c92';

const DEFAULT_ASSIGNMENTS = [
  {
    id: 'a1111111-1111-4111-8111-111111111111',
    title: 'Zero Trust Architecture & Microsegmentation',
    description:
      'Analyze core Zero Trust principles (NIST SP 800-207) and explain how microsegmentation and continuous verification mitigate lateral movement in enterprise networks.',
    deadline: '2026-10-25T23:59:59.000Z',
    created_by: 'faculty-00000000-0000-4000-8000-000000000001',
    faculty_name: 'Dr. Alan Vance',
    created_at: '2026-10-01T10:00:00.000Z',
  },
  {
    id: 'a2222222-2222-4222-8222-222222222222',
    title: 'Cloudflare Access & Outbound Tunnel Implementation',
    description:
      'Document the deployment of an outbound-only reverse tunnel using cloudflared. Evaluate the security posture differences between legacy VPNs and edge identity assertions.',
    deadline: '2026-11-05T23:59:59.000Z',
    created_by: 'faculty-00000000-0000-4000-8000-000000000001',
    faculty_name: 'Dr. Alan Vance',
    created_at: '2026-10-02T10:00:00.000Z',
  },
  {
    id: 'a3333333-3333-4333-8333-333333333333',
    title: 'Cryptographic Verification of Edge Identity JWTs',
    description:
      'Implement an Express verification handler that parses Cf-Access-Jwt-Assertion headers and validates them using Cloudflare JWKS public keys.',
    deadline: '2026-11-20T23:59:59.000Z',
    created_by: 'faculty-00000000-0000-4000-8000-000000000001',
    faculty_name: 'Dr. Alan Vance',
    created_at: '2026-10-03T10:00:00.000Z',
  },
];

// Isolate-scoped fallback store mimicking database tables
const store = {
  users: SEED_USERS.map((u) => ({ ...u })),
  assignments: DEFAULT_ASSIGNMENTS.map((a) => ({ ...a })),
  submissions: [],
  files: new Map(),
  access_logs: [
    {
      id: 'log-00000000-0000-4000-8000-000000000001',
      user_id: 'admin-00000000-0000-4000-8000-000000000001',
      endpoint: '/api/auth/directory',
      action: 'DIRECTORY_SEED_VERIFIED',
      result: 'ALLOW',
      ip_address: '127.0.0.1',
      created_at: '2026-10-09T09:00:00.000Z',
    },
  ],
};

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

const ALLOWED_EXTENSIONS = ['.pdf', '.doc', '.docx'];
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const WORKER_START_MS = Date.now();

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
    'Access-Control-Expose-Headers': 'Content-Disposition',
    'Vary': 'Origin',
  };
}

function jsonResponse(request, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(request),
    },
  });
}

function getClientIp(request) {
  return (
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    '127.0.0.1'
  );
}

function logAccess({ userId = null, endpoint, action, result = 'ALLOW', ipAddress = '127.0.0.1' }) {
  const normalized = ['ALLOW', 'SUCCESS'].includes(String(result).toUpperCase())
    ? 'ALLOW'
    : ['BLOCK', 'DENIED', 'FORBIDDEN'].includes(String(result).toUpperCase())
      ? 'BLOCK'
      : 'FAILURE';

  store.access_logs.push({
    id: crypto.randomUUID(),
    user_id: userId,
    endpoint,
    action,
    result: normalized,
    ip_address: ipAddress,
    created_at: new Date().toISOString(),
  });
}

// -----------------------------------------------------------------------------
// Web Crypto Utilities (SHA-256 / PBKDF2 / HS256 JWT)
// -----------------------------------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function base64UrlEncode(input) {
  const bytes = typeof input === 'string' ? encoder.encode(input) : new Uint8Array(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecodeToBytes(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

async function hashPasswordEdge(password) {
  const saltBytes = crypto.getRandomValues(new Uint8Array(16));
  const saltHex = bytesToHex(saltBytes);
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations: 10000, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return `pbkdf2$${saltHex}$${bytesToHex(new Uint8Array(bits))}`;
}

async function verifyPassword(password, storedHash) {
  if (!password || !storedHash) return false;

  if (storedHash === BCRYPT_DEFAULT_PASSWORD_HASH) {
    const candidate = await sha256Hex(password);
    return timingSafeEqual(candidate, DEFAULT_PASSWORD_SHA256);
  }

  if (storedHash.startsWith('pbkdf2$')) {
    const [, saltHex, expectedHex] = storedHash.split('$');
    if (!saltHex || !expectedHex) return false;
    const saltBytes = new Uint8Array(saltHex.match(/.{2}/g).map((h) => parseInt(h, 16)));
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      encoder.encode(password),
      { name: 'PBKDF2' },
      false,
      ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: saltBytes, iterations: 10000, hash: 'SHA-256' },
      keyMaterial,
      256
    );
    const actualHex = bytesToHex(new Uint8Array(bits));
    return timingSafeEqual(actualHex, expectedHex);
  }

  return false;
}

function getJwtSecret(env) {
  return env?.JWT_SECRET || 'zerotrust_assignment_gateway_fallback_secret';
}

async function signJwt(user, secret) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      iat: now,
      exp: now + 86400,
    })
  );
  const signingInput = `${header}.${payload}`;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(signingInput));
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

async function verifyJwt(token, secret) {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed token');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const signingInput = `${headerB64}.${payloadB64}`;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const sigBytes = base64UrlDecodeToBytes(sigB64);
  const valid = await crypto.subtle.verify('HMAC', key, sigBytes, encoder.encode(signingInput));
  if (!valid) {
    throw new Error('Invalid token signature');
  }

  const payload = JSON.parse(decoder.decode(base64UrlDecodeToBytes(payloadB64)));
  if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) {
    const err = new Error('Token expired');
    err.name = 'TokenExpiredError';
    throw err;
  }
  return payload;
}

function extractToken(request, url) {
  const authHeader = request.headers.get('Authorization') || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  const queryToken = url.searchParams.get('token');
  return queryToken ? queryToken.trim() : null;
}

async function requireAuth(request, url, env) {
  const ipAddress = getClientIp(request);
  const endpoint = url.pathname + url.search;
  const token = extractToken(request, url);

  if (!token) {
    logAccess({ userId: null, endpoint, action: 'UNAUTHORIZED_API_ATTEMPT', result: 'FAILURE', ipAddress });
    return {
      errorResponse: jsonResponse(
        request,
        { success: false, error: 'Unauthorized', message: 'Authentication required. No token provided.' },
        401
      ),
    };
  }

  let decoded;
  try {
    decoded = await verifyJwt(token, getJwtSecret(env));
  } catch (err) {
    logAccess({ userId: null, endpoint, action: 'UNAUTHORIZED_API_ATTEMPT', result: 'FAILURE', ipAddress });
    const message =
      err.name === 'TokenExpiredError'
        ? 'Token has expired. Please log in again.'
        : 'Invalid authentication token.';
    return {
      errorResponse: jsonResponse(request, { success: false, error: 'Unauthorized', message }, 401),
    };
  }

  const stored = store.users.find((u) => u.id === decoded.id);
  const user = stored
    ? { id: stored.id, name: stored.name, email: stored.email, role: stored.role }
    : decoded?.id && decoded?.email && decoded?.role
      ? {
          id: decoded.id,
          name: decoded.name || decoded.email.split('@')[0],
          email: decoded.email,
          role: decoded.role,
        }
      : null;

  if (!user) {
    return {
      errorResponse: jsonResponse(
        request,
        {
          success: false,
          error: 'Unauthorized',
          message: 'The user belonging to this token no longer exists.',
        },
        401
      ),
    };
  }

  return { user };
}

function requireRole(request, url, user, allowedRoles) {
  if (!user || !allowedRoles.includes(user.role)) {
    logAccess({
      userId: user?.id || null,
      endpoint: url.pathname,
      action: 'UNAUTHORIZED_API_ATTEMPT',
      result: 'BLOCK',
      ipAddress: getClientIp(request),
    });
    return jsonResponse(
      request,
      {
        success: false,
        error: 'Forbidden',
        message: `Forbidden: Access denied. Required role: ${allowedRoles.join(' or ')}.`,
      },
      403
    );
  }
  return null;
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

function enrichSubmission(sub) {
  const student = store.users.find((u) => u.id === sub.student_id);
  const assign = store.assignments.find((a) => a.id === sub.assignment_id);
  return {
    ...sub,
    student_name: student ? student.name : 'Enrolled Student',
    student_email: student ? student.email : 'student@gateway.edu',
    assignment_title: assign ? assign.title : 'Coursework Assignment',
    assignment_description: assign ? assign.description : '',
    assignment_deadline: assign ? assign.deadline : null,
    created_by: assign ? assign.created_by : null,
  };
}

// -----------------------------------------------------------------------------
// Optional Upstream Backend Proxy (Cloudflare Tunnel / External Express Host)
// -----------------------------------------------------------------------------

async function proxyToExternalBackend(request, url, env) {
  const baseUrl = env.BACKEND_API_URL.trim().replace(/\/+$/, '');
  const targetOrigin = baseUrl.endsWith('/api') ? baseUrl.slice(0, -4) : baseUrl;
  const targetUrl = `${targetOrigin}${url.pathname}${url.search}`;

  const proxyHeaders = new Headers(request.headers);
  proxyHeaders.set('X-Forwarded-Host', url.host);
  proxyHeaders.set('X-Forwarded-Proto', 'https');

  const init = {
    method: request.method,
    headers: proxyHeaders,
    redirect: 'manual',
  };

  if (!['GET', 'HEAD'].includes(request.method)) {
    init.body = await request.arrayBuffer();
  }

  try {
    const upstream = await fetch(targetUrl, init);
    const respHeaders = new Headers(upstream.headers);
    const cors = corsHeaders(request);
    Object.entries(cors).forEach(([k, v]) => respHeaders.set(k, v));

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: respHeaders,
    });
  } catch (err) {
    return jsonResponse(
      request,
      {
        success: false,
        error: 'Bad Gateway',
        message: `Backend upstream unreachable: ${err.message}`,
      },
      502
    );
  }
}

// -----------------------------------------------------------------------------
// API Router
// -----------------------------------------------------------------------------

async function handleApiRequest(request, url, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  if (env?.BACKEND_API_URL && env.BACKEND_API_URL.trim()) {
    return proxyToExternalBackend(request, url, env);
  }

  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();
  const ip = getClientIp(request);

  // Health Check
  if (method === 'GET' && path === '/api/health') {
    return jsonResponse(request, {
      success: true,
      message: 'ZeroTrust Assignment Gateway API is running (Cloudflare Workers Edge)',
      environment: 'production',
      uptime: Math.floor((Date.now() - WORKER_START_MS) / 1000),
      timestamp: new Date().toISOString(),
    });
  }

  // POST /api/auth/login
  if (method === 'POST' && path === '/api/auth/login') {
    const { email, password } = await readJsonBody(request);
    if (!email || !password) {
      return jsonResponse(request, { success: false, message: 'Email and password are required.' }, 400);
    }

    const user = store.users.find((u) => u.email.toLowerCase() === String(email).trim().toLowerCase());
    if (!user) {
      logAccess({ endpoint: '/api/auth/login', action: 'LOGIN_FAILURE', result: 'FAILURE', ipAddress: ip });
      return jsonResponse(
        request,
        { success: false, error: 'Unauthorized', message: 'Invalid email or password.' },
        401
      );
    }

    const isValid = await verifyPassword(String(password), user.password);
    if (!isValid) {
      logAccess({
        userId: user.id,
        endpoint: '/api/auth/login',
        action: 'LOGIN_FAILURE',
        result: 'FAILURE',
        ipAddress: ip,
      });
      return jsonResponse(
        request,
        { success: false, error: 'Unauthorized', message: 'Invalid email or password.' },
        401
      );
    }

    const token = await signJwt(user, getJwtSecret(env));
    logAccess({
      userId: user.id,
      endpoint: '/api/auth/login',
      action: 'LOGIN_SUCCESS',
      result: 'ALLOW',
      ipAddress: ip,
    });

    return jsonResponse(request, {
      success: true,
      message: 'Login successful.',
      data: {
        token,
        user: { id: user.id, name: user.name, email: user.email, role: user.role },
      },
    });
  }

  // POST /api/auth/register
  if (method === 'POST' && path === '/api/auth/register') {
    const { name, email, password, role } = await readJsonBody(request);
    if (!name || !email || !password || !role) {
      return jsonResponse(
        request,
        { success: false, message: 'All fields (name, email, password, role) are required.' },
        400
      );
    }

    const normalizedRole = String(role).toLowerCase().trim();
    if (normalizedRole === 'admin') {
      logAccess({ endpoint: '/api/auth/register', action: 'UNAUTHORIZED_API_ATTEMPT', result: 'BLOCK', ipAddress: ip });
      return jsonResponse(
        request,
        { success: false, message: 'Self-registration as administrator is strictly prohibited.' },
        403
      );
    }

    if (!['student', 'faculty'].includes(normalizedRole)) {
      return jsonResponse(
        request,
        { success: false, message: 'Invalid role specified. Allowed roles are "student" or "faculty".' },
        400
      );
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return jsonResponse(request, { success: false, message: 'Please provide a valid email address.' }, 400);
    }

    if (String(password).length < 6) {
      return jsonResponse(
        request,
        { success: false, message: 'Password must be at least 6 characters long.' },
        400
      );
    }

    if (store.users.some((u) => u.email.toLowerCase() === normalizedEmail)) {
      return jsonResponse(
        request,
        { success: false, message: 'An account with this email address already exists.' },
        409
      );
    }

    const hashedPassword = await hashPasswordEdge(String(password));
    const newUser = {
      id: crypto.randomUUID(),
      name: String(name).trim(),
      email: normalizedEmail,
      password: hashedPassword,
      role: normalizedRole,
      created_at: new Date().toISOString(),
    };
    store.users.push(newUser);

    const token = await signJwt(newUser, getJwtSecret(env));
    logAccess({
      userId: newUser.id,
      endpoint: '/api/auth/register',
      action: 'REGISTER',
      result: 'ALLOW',
      ipAddress: ip,
    });

    return jsonResponse(
      request,
      {
        success: true,
        message: 'User registered successfully.',
        data: {
          token,
          user: { id: newUser.id, name: newUser.name, email: newUser.email, role: newUser.role },
        },
      },
      201
    );
  }

  // POST /api/auth/forgot-password
  if (method === 'POST' && path === '/api/auth/forgot-password') {
    const { email } = await readJsonBody(request);
    if (!email) {
      return jsonResponse(request, { success: false, message: 'Please provide your institutional email address.' }, 400);
    }

    const user = store.users.find((u) => u.email.toLowerCase() === String(email).trim().toLowerCase());
    if (!user) {
      logAccess({
        endpoint: '/api/auth/forgot-password',
        action: 'FORGOT_PASSWORD_NOT_FOUND',
        result: 'BLOCK',
        ipAddress: ip,
      });
      return jsonResponse(
        request,
        { success: false, message: 'No institutional account found with this email address.' },
        404
      );
    }

    logAccess({
      userId: user.id,
      endpoint: '/api/auth/forgot-password',
      action: 'FORGOT_PASSWORD_VERIFIED',
      result: 'ALLOW',
      ipAddress: ip,
    });

    return jsonResponse(request, {
      success: true,
      message: `Identity verified for ${user.name} (${user.role.toUpperCase()}). You may now reset your password.`,
      data: { email: user.email, name: user.name, role: user.role },
    });
  }

  // POST /api/auth/reset-password
  if (method === 'POST' && path === '/api/auth/reset-password') {
    const { email, newPassword } = await readJsonBody(request);
    if (!email || !newPassword) {
      return jsonResponse(request, { success: false, message: 'Email and new password are required.' }, 400);
    }
    if (String(newPassword).length < 6) {
      return jsonResponse(
        request,
        { success: false, message: 'Password must be at least 6 characters long.' },
        400
      );
    }

    const user = store.users.find((u) => u.email.toLowerCase() === String(email).trim().toLowerCase());
    if (!user) {
      return jsonResponse(request, { success: false, message: 'Account not found.' }, 404);
    }

    user.password = await hashPasswordEdge(String(newPassword));
    logAccess({
      userId: user.id,
      endpoint: '/api/auth/reset-password',
      action: 'PASSWORD_RESET_SUCCESS',
      result: 'ALLOW',
      ipAddress: ip,
    });

    return jsonResponse(request, {
      success: true,
      message: 'Password successfully updated. You may now log in.',
    });
  }

  // POST /api/auth/logout
  if (method === 'POST' && path === '/api/auth/logout') {
    let userId = null;
    const token = extractToken(request, url);
    if (token) {
      try {
        const decoded = await verifyJwt(token, getJwtSecret(env));
        userId = decoded?.id || null;
      } catch {
        // Ignore expired/invalid logout tokens
      }
    }
    logAccess({ userId, endpoint: '/api/auth/logout', action: 'LOGOUT', result: 'ALLOW', ipAddress: ip });
    return jsonResponse(request, { success: true, message: 'Logged out successfully.' });
  }

  // GET /api/auth/directory
  if (method === 'GET' && path === '/api/auth/directory') {
    const safeUsers = store.users.map(({ password: _, ...u }) => u);
    const students = safeUsers.filter((u) => u.role === 'student');
    const faculty = safeUsers.filter((u) => u.role === 'faculty');
    const admins = safeUsers.filter((u) => u.role === 'admin');
    return jsonResponse(request, {
      success: true,
      data: {
        counts: { total: safeUsers.length, students: students.length, faculty: faculty.length, admins: admins.length },
        students,
        faculty,
        admins,
      },
    });
  }

  // GET /api/auth/me
  if (method === 'GET' && path === '/api/auth/me') {
    const auth = await requireAuth(request, url, env);
    if (auth.errorResponse) return auth.errorResponse;
    return jsonResponse(request, {
      success: true,
      message: 'User profile retrieved successfully.',
      data: { user: auth.user },
    });
  }

  // ---------------------------------------------------------------------------
  // Assignment Routes
  // ---------------------------------------------------------------------------

  if (method === 'GET' && path === '/api/assignments') {
    const auth = await requireAuth(request, url, env);
    if (auth.errorResponse) return auth.errorResponse;

    const roleErr = requireRole(request, url, auth.user, ['student', 'faculty', 'admin']);
    if (roleErr) return roleErr;

    let data = store.assignments;
    if (auth.user.role === 'student') {
      const mySubs = store.submissions.filter((s) => s.student_id === auth.user.id);
      const subMap = new Map(mySubs.map((s) => [s.assignment_id, s]));
      data = store.assignments.map((a) => {
        const sub = subMap.get(a.id);
        return {
          ...a,
          submission_status: sub ? sub.status : 'not_submitted',
          my_submission: sub || null,
        };
      });
    }

    logAccess({
      userId: auth.user.id,
      endpoint: '/api/assignments',
      action: 'VIEW_ASSIGNMENTS',
      result: 'ALLOW',
      ipAddress: ip,
    });

    return jsonResponse(request, { success: true, data });
  }

  if (method === 'POST' && path === '/api/assignments') {
    const auth = await requireAuth(request, url, env);
    if (auth.errorResponse) return auth.errorResponse;

    const roleErr = requireRole(request, url, auth.user, ['faculty']);
    if (roleErr) return roleErr;

    const { title, description, deadline } = await readJsonBody(request);
    if (!title || !deadline) {
      return jsonResponse(
        request,
        { success: false, error: 'Bad Request', message: 'Assignment title and deadline are required.' },
        400
      );
    }

    const parsedDeadline = new Date(deadline);
    if (Number.isNaN(parsedDeadline.getTime())) {
      return jsonResponse(
        request,
        { success: false, error: 'Bad Request', message: 'Invalid deadline format. Please provide a valid date.' },
        400
      );
    }

    const assignment = {
      id: crypto.randomUUID(),
      title: String(title).trim(),
      description: description ? String(description).trim() : '',
      deadline: parsedDeadline.toISOString(),
      created_by: auth.user.id,
      faculty_name: auth.user.name || 'Course Instructor',
      created_at: new Date().toISOString(),
    };
    store.assignments.unshift(assignment);

    logAccess({
      userId: auth.user.id,
      endpoint: '/api/assignments',
      action: 'CREATE_ASSIGNMENT',
      result: 'ALLOW',
      ipAddress: ip,
    });

    return jsonResponse(request, { success: true, message: 'Assignment created successfully.', data: assignment }, 201);
  }

  const assignmentDetailMatch = path.match(/^\/api\/assignments\/([^/]+)$/);
  if (method === 'GET' && assignmentDetailMatch) {
    const auth = await requireAuth(request, url, env);
    if (auth.errorResponse) return auth.errorResponse;

    const roleErr = requireRole(request, url, auth.user, ['student', 'faculty', 'admin']);
    if (roleErr) return roleErr;

    const id = assignmentDetailMatch[1];
    const assignment = store.assignments.find((a) => a.id === id);
    if (!assignment) {
      logAccess({
        userId: auth.user.id,
        endpoint: `/api/assignments/${id}`,
        action: 'VIEW_ASSIGNMENT',
        result: 'FAILURE',
        ipAddress: ip,
      });
      return jsonResponse(request, { success: false, error: 'Not Found', message: 'Assignment not found.' }, 404);
    }

    const data = { ...assignment };
    if (auth.user.role === 'student') {
      const mySub = store.submissions.find((s) => s.assignment_id === id && s.student_id === auth.user.id) || null;
      data.my_submission = mySub;
      data.submission_status = mySub ? mySub.status : 'not_submitted';
    }

    logAccess({
      userId: auth.user.id,
      endpoint: `/api/assignments/${id}`,
      action: 'VIEW_ASSIGNMENT',
      result: 'ALLOW',
      ipAddress: ip,
    });

    return jsonResponse(request, { success: true, data });
  }

  // ---------------------------------------------------------------------------
  // Submission Routes
  // ---------------------------------------------------------------------------

  if (method === 'GET' && path === '/api/submissions/my') {
    const auth = await requireAuth(request, url, env);
    if (auth.errorResponse) return auth.errorResponse;

    const roleErr = requireRole(request, url, auth.user, ['student']);
    if (roleErr) return roleErr;

    const submissions = store.submissions
      .filter((s) => s.student_id === auth.user.id)
      .map(enrichSubmission);

    logAccess({
      userId: auth.user.id,
      endpoint: '/api/submissions/my',
      action: 'SUBMISSION_ACCESS',
      result: 'ALLOW',
      ipAddress: ip,
    });

    return jsonResponse(request, { success: true, data: submissions });
  }

  if (method === 'POST' && path === '/api/submissions') {
    const auth = await requireAuth(request, url, env);
    if (auth.errorResponse) return auth.errorResponse;

    const roleErr = requireRole(request, url, auth.user, ['student']);
    if (roleErr) return roleErr;

    const contentType = request.headers.get('Content-Type') || '';
    let assignmentId = null;
    let fileUrl = null;
    let storageProvider = 'edge_storage';

    if (contentType.includes('multipart/form-data')) {
      const formData = await request.formData();
      assignmentId = formData.get('assignment_id');
      const uploadedFile = formData.get('file');
      const fallbackUrl = formData.get('file_url');

      if (uploadedFile && typeof uploadedFile === 'object' && 'arrayBuffer' in uploadedFile) {
        const fileName = uploadedFile.name || 'submission.pdf';
        const lowerName = fileName.toLowerCase();
        const hasAllowedExt = ALLOWED_EXTENSIONS.some((ext) => lowerName.endsWith(ext));
        if (!hasAllowedExt && !ALLOWED_MIME_TYPES.has(uploadedFile.type)) {
          return jsonResponse(
            request,
            { success: false, error: 'Bad Request', message: 'Only PDF, DOC, and DOCX files are permitted.' },
            400
          );
        }
        if (uploadedFile.size > MAX_UPLOAD_BYTES) {
          return jsonResponse(
            request,
            { success: false, error: 'Bad Request', message: 'File exceeds the 15MB Zero Trust upload limit.' },
            400
          );
        }

        const storageKey = `assignments/${auth.user.id}/${assignmentId}/${fileName}`;
        const buffer = await uploadedFile.arrayBuffer();
        store.files.set(storageKey, {
          name: fileName,
          mimeType: uploadedFile.type || 'application/pdf',
          bytes: buffer,
        });
        fileUrl = storageKey;
      } else if (fallbackUrl) {
        fileUrl = String(fallbackUrl).trim();
        storageProvider = 'external_url';
      }
    } else {
      const body = await readJsonBody(request);
      assignmentId = body.assignment_id;
      fileUrl = body.file_url ? String(body.file_url).trim() : null;
      storageProvider = 'external_url';
    }

    if (!assignmentId) {
      return jsonResponse(request, { success: false, error: 'Bad Request', message: 'assignment_id is required.' }, 400);
    }

    const assignment = store.assignments.find((a) => a.id === assignmentId);
    if (!assignment) {
      return jsonResponse(request, { success: false, error: 'Not Found', message: 'Assignment not found.' }, 404);
    }

    if (!fileUrl) {
      return jsonResponse(
        request,
        { success: false, error: 'Bad Request', message: 'Please choose a valid PDF, DOC, or DOCX file to submit.' },
        400
      );
    }

    const existingIndex = store.submissions.findIndex(
      (s) => s.assignment_id === assignmentId && s.student_id === auth.user.id
    );

    let submission;
    if (existingIndex >= 0) {
      store.submissions[existingIndex] = {
        ...store.submissions[existingIndex],
        file_url: fileUrl,
        submitted_at: new Date().toISOString(),
        status: 'resubmitted',
      };
      submission = store.submissions[existingIndex];
    } else {
      submission = {
        id: crypto.randomUUID(),
        assignment_id: assignmentId,
        student_id: auth.user.id,
        file_url: fileUrl,
        submitted_at: new Date().toISOString(),
        status: 'submitted',
        marks: null,
        feedback: null,
      };
      store.submissions.push(submission);
    }

    logAccess({
      userId: auth.user.id,
      endpoint: '/api/submissions',
      action: 'ASSIGNMENT_UPLOAD',
      result: 'ALLOW',
      ipAddress: ip,
    });

    return jsonResponse(
      request,
      {
        success: true,
        message: 'Assignment coursework submitted successfully.',
        data: {
          ...submission,
          storage_provider: storageProvider,
          assignment_title: assignment.title,
        },
      },
      201
    );
  }

  const subFileMatch = path.match(/^\/api\/submissions\/([^/]+)\/file$/);
  if (method === 'GET' && subFileMatch) {
    const auth = await requireAuth(request, url, env);
    if (auth.errorResponse) return auth.errorResponse;

    const id = subFileMatch[1];
    const submission = store.submissions.find((s) => s.id === id);
    if (!submission) {
      logAccess({
        userId: auth.user.id,
        endpoint: `/api/submissions/${id}/file`,
        action: 'SUBMISSION_ACCESS',
        result: 'FAILURE',
        ipAddress: ip,
      });
      return jsonResponse(request, { success: false, error: 'Not Found', message: 'Submission record not found.' }, 404);
    }

    if (auth.user.role === 'student' && submission.student_id !== auth.user.id) {
      logAccess({
        userId: auth.user.id,
        endpoint: `/api/submissions/${id}/file`,
        action: 'UNAUTHORIZED_API_ATTEMPT',
        result: 'BLOCK',
        ipAddress: ip,
      });
      return jsonResponse(
        request,
        {
          success: false,
          error: 'Forbidden',
          message: "Forbidden: You do not have permission to access another student's submission file.",
        },
        403
      );
    }

    logAccess({
      userId: auth.user.id,
      endpoint: `/api/submissions/${id}/file`,
      action: 'SUBMISSION_ACCESS',
      result: 'ALLOW',
      ipAddress: ip,
    });

    if (url.searchParams.get('format') === 'json') {
      const isExternal = /^https?:\/\//i.test(submission.file_url);
      return jsonResponse(request, {
        success: true,
        download_url: isExternal ? submission.file_url : `/api/submissions/${id}/file?download=true`,
        storage_mode: isExternal ? 'external_url' : 'edge_secure',
      });
    }

    const storedFile = store.files.get(submission.file_url);
    if (storedFile) {
      return new Response(storedFile.bytes, {
        status: 200,
        headers: {
          'Content-Type': storedFile.mimeType,
          'Content-Disposition': `attachment; filename="${storedFile.name}"`,
          ...corsHeaders(request),
        },
      });
    }

    if (/^https?:\/\//i.test(submission.file_url)) {
      return Response.redirect(submission.file_url, 302);
    }

    return new Response(`ZeroTrust Artifact Reference: ${submission.file_url}\nSubmitted At: ${submission.submitted_at}`, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="submission-${id}.txt"`,
        ...corsHeaders(request),
      },
    });
  }

  const subDetailMatch = path.match(/^\/api\/submissions\/([^/]+)$/);
  if (method === 'GET' && subDetailMatch) {
    const auth = await requireAuth(request, url, env);
    if (auth.errorResponse) return auth.errorResponse;

    const id = subDetailMatch[1];
    const submission = store.submissions.find((s) => s.id === id);
    if (!submission) {
      logAccess({
        userId: auth.user.id,
        endpoint: `/api/submissions/${id}`,
        action: 'SUBMISSION_ACCESS',
        result: 'FAILURE',
        ipAddress: ip,
      });
      return jsonResponse(request, { success: false, error: 'Not Found', message: 'Submission not found.' }, 404);
    }

    if (auth.user.role === 'student' && submission.student_id !== auth.user.id) {
      logAccess({
        userId: auth.user.id,
        endpoint: `/api/submissions/${id}`,
        action: 'UNAUTHORIZED_API_ATTEMPT',
        result: 'BLOCK',
        ipAddress: ip,
      });
      return jsonResponse(
        request,
        {
          success: false,
          error: 'Forbidden',
          message: "Forbidden: You do not have permission to access another student's submission.",
        },
        403
      );
    }

    logAccess({
      userId: auth.user.id,
      endpoint: `/api/submissions/${id}`,
      action: 'SUBMISSION_ACCESS',
      result: 'ALLOW',
      ipAddress: ip,
    });

    return jsonResponse(request, { success: true, data: enrichSubmission(submission) });
  }

  // ---------------------------------------------------------------------------
  // Faculty Routes
  // ---------------------------------------------------------------------------

  if (method === 'GET' && path === '/api/faculty/assignments') {
    const auth = await requireAuth(request, url, env);
    if (auth.errorResponse) return auth.errorResponse;

    const roleErr = requireRole(request, url, auth.user, ['faculty']);
    if (roleErr) return roleErr;

    const facultyAssignments = store.assignments.filter(
      (a) => a.created_by === auth.user.id || a.created_by === 'faculty-00000000-0000-4000-8000-000000000001'
    );
    const enriched = facultyAssignments.map((a) => {
      const subs = store.submissions.filter((s) => s.assignment_id === a.id);
      return {
        ...a,
        total_submissions: subs.length,
        graded_submissions: subs.filter((s) => s.marks !== null).length,
      };
    });

    logAccess({
      userId: auth.user.id,
      endpoint: '/api/faculty/assignments',
      action: 'FACULTY_VIEW_ASSIGNMENTS',
      result: 'ALLOW',
      ipAddress: ip,
    });

    return jsonResponse(request, { success: true, data: enriched });
  }

  if (method === 'GET' && path === '/api/faculty/submissions') {
    const auth = await requireAuth(request, url, env);
    if (auth.errorResponse) return auth.errorResponse;

    const roleErr = requireRole(request, url, auth.user, ['faculty']);
    if (roleErr) return roleErr;

    const submissions = store.submissions.map(enrichSubmission);
    logAccess({
      userId: auth.user.id,
      endpoint: '/api/faculty/submissions',
      action: 'SUBMISSION_ACCESS',
      result: 'ALLOW',
      ipAddress: ip,
    });

    return jsonResponse(request, { success: true, data: submissions });
  }

  const facultySubMatch = path.match(/^\/api\/faculty\/submissions\/([^/]+)$/);
  if (method === 'GET' && facultySubMatch) {
    const auth = await requireAuth(request, url, env);
    if (auth.errorResponse) return auth.errorResponse;

    const roleErr = requireRole(request, url, auth.user, ['faculty']);
    if (roleErr) return roleErr;

    const id = facultySubMatch[1];
    const submission = store.submissions.find((s) => s.id === id);
    if (!submission) {
      logAccess({
        userId: auth.user.id,
        endpoint: `/api/faculty/submissions/${id}`,
        action: 'SUBMISSION_ACCESS',
        result: 'FAILURE',
        ipAddress: ip,
      });
      return jsonResponse(request, { success: false, error: 'Not Found', message: 'Submission not found.' }, 404);
    }

    logAccess({
      userId: auth.user.id,
      endpoint: `/api/faculty/submissions/${id}`,
      action: 'SUBMISSION_ACCESS',
      result: 'ALLOW',
      ipAddress: ip,
    });

    return jsonResponse(request, { success: true, data: enrichSubmission(submission) });
  }

  const facultyGradeMatch = path.match(/^\/api\/faculty\/submissions\/([^/]+)\/grade$/);
  if (method === 'POST' && facultyGradeMatch) {
    const auth = await requireAuth(request, url, env);
    if (auth.errorResponse) return auth.errorResponse;

    const roleErr = requireRole(request, url, auth.user, ['faculty']);
    if (roleErr) return roleErr;

    const id = facultyGradeMatch[1];
    const { marks, feedback } = await readJsonBody(request);
    if (marks === undefined || marks === null || Number.isNaN(Number(marks))) {
      return jsonResponse(
        request,
        { success: false, error: 'Bad Request', message: 'A valid numeric marks score is required.' },
        400
      );
    }

    const numericMarks = parseFloat(marks);
    if (numericMarks < 0 || numericMarks > 100) {
      return jsonResponse(
        request,
        { success: false, error: 'Bad Request', message: 'Marks must be a value between 0 and 100.' },
        400
      );
    }

    const index = store.submissions.findIndex((s) => s.id === id);
    if (index < 0) {
      return jsonResponse(
        request,
        { success: false, error: 'Not Found', message: 'Submission not found to evaluate.' },
        404
      );
    }

    store.submissions[index] = {
      ...store.submissions[index],
      marks: numericMarks,
      feedback: feedback ? String(feedback).trim() : '',
      status: 'graded',
    };

    logAccess({
      userId: auth.user.id,
      endpoint: `/api/faculty/submissions/${id}/grade`,
      action: 'FACULTY_GRADING',
      result: 'ALLOW',
      ipAddress: ip,
    });

    return jsonResponse(request, {
      success: true,
      message: 'Submission evaluated and graded successfully.',
      data: store.submissions[index],
    });
  }

  // ---------------------------------------------------------------------------
  // Admin & Security Audit Routes
  // ---------------------------------------------------------------------------

  if (method === 'GET' && path === '/api/admin/overview') {
    const auth = await requireAuth(request, url, env);
    if (auth.errorResponse) return auth.errorResponse;

    const roleErr = requireRole(request, url, auth.user, ['admin']);
    if (roleErr) return roleErr;

    logAccess({
      userId: auth.user.id,
      endpoint: '/api/admin/overview',
      action: 'ADMIN_VIEW_OVERVIEW',
      result: 'ALLOW',
      ipAddress: ip,
    });

    return jsonResponse(request, {
      success: true,
      message: 'Zero Trust Administrator Overview.',
      data: {
        adminUser: auth.user.email,
        role: auth.user.role,
        gatewayStatus: 'active',
        zeroTrustPolicy: 'enforced',
        features: ['user_management', 'system_audit', 'policy_editor'],
      },
    });
  }

  if (method === 'GET' && path === '/api/admin/logs') {
    const auth = await requireAuth(request, url, env);
    if (auth.errorResponse) return auth.errorResponse;

    const roleErr = requireRole(request, url, auth.user, ['admin']);
    if (roleErr) return roleErr;

    logAccess({
      userId: auth.user.id,
      endpoint: '/api/admin/logs',
      action: 'ADMIN_VIEW_AUDIT_LOGS',
      result: 'ALLOW',
      ipAddress: ip,
    });

    const data = [...store.access_logs].reverse().slice(0, 50);
    return jsonResponse(request, { success: true, data });
  }

  if (method === 'GET' && path === '/api/security/logs') {
    const auth = await requireAuth(request, url, env);
    if (auth.errorResponse) return auth.errorResponse;

    const roleErr = requireRole(request, url, auth.user, ['admin', 'faculty']);
    if (roleErr) return roleErr;

    const limit = parseInt(url.searchParams.get('limit'), 10) || 100;
    const logs = [...store.access_logs]
      .reverse()
      .slice(0, limit)
      .map((log) => {
        const actor = log.user_id ? store.users.find((u) => u.id === log.user_id) : null;
        return {
          ...log,
          user_name: actor ? actor.name : null,
          user_email: actor ? actor.email : null,
          user_role: actor ? actor.role : null,
        };
      });

    const stats = {
      totalRequests: store.access_logs.length,
      allowed: store.access_logs.filter((r) => r.result === 'ALLOW').length,
      blocked: store.access_logs.filter((r) => r.result === 'BLOCK').length,
      authFailures: store.access_logs.filter(
        (r) => r.result === 'FAILURE' || r.action === 'LOGIN_FAILURE'
      ).length,
    };

    return jsonResponse(request, {
      success: true,
      message: 'Zero Trust gateway security audit logs retrieved successfully.',
      isCloudflare: true,
      source: 'cloudflare_worker_zero_trust_gateway',
      stats,
      data: logs,
    });
  }

  return jsonResponse(
    request,
    { success: false, error: 'Not Found', message: `Route ${method} ${path} not found.` },
    404
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      return handleApiRequest(request, url, env);
    }

    return env.ASSETS.fetch(request);
  },
};
