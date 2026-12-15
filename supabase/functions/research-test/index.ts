// research-test — Supabase Edge Function
// Runs the research "standard puzzle set" (ชุดโจทย์มาตรฐาน) for test.html.
// Issues one item at a time and checks each answer server-side, the same
// way new-round / submit-answer do for Challenge, so a sitting's results
// can be trusted as research data.
//
// Actions (POST JSON { action, ... }):
//   status → { eligible, open, sittingNo, total, answered, done, correct? }
//   next   → { answerId, numbers, timeSeconds, itemNo, total }  or  { done, correct, total }
//   answer { answerId, tokens } | { answerId, skip: true } → { ok, done }
//
// One try per item; students get no right/wrong feedback until the end.
// Who may sit: students whose classroom is in research_config.classrooms
// while is_open is true. Admins may always sit it (to try it out); the
// research export leaves admins out.
//
// Deploy via Supabase Dashboard → Edge Functions → Deploy a new function
// → Via Editor → name it exactly "research-test" → paste this file's
// content → Deploy. Turn OFF "Verify JWT".

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const EPS = 1e-6;
const TARGET = 24;
const MAX_TOKENS = 40;
const MAX_FACTORIAL = 10;
const MAX_ABS = 1e9;
const TIME_GRACE_MS = 5000;

interface Token {
  type: 'num' | 'op' | 'paren' | 'func' | 'post';
  value: number | string;
}

// Same evaluator as js/puzzle.js (Practice) — keep the two in sync.
//   expr    := term (('+'|'-') term)*
//   term    := power (('*'|'/') power)*
//   power   := unary ('^' power)?          (^ is right-associative)
//   unary   := '√' unary | postfix
//   postfix := primary '!'*
//   primary := num | '(' expr ')'
// Throws on anything malformed or not computable (÷0, √ of a negative,
// n! of a non-whole/negative/>10 n, results beyond ±1e9). The token list
// comes from the client, so every token is validated here.
function evaluateTokens(tokens: Token[]): number {
  if (!Array.isArray(tokens) || tokens.length === 0 || tokens.length > MAX_TOKENS) throw new Error('INVALID');
  let pos = 0;
  const peek = () => tokens[pos];
  const isOp = (t: Token | undefined, ...ops: string[]) => !!t && t.type === 'op' && ops.includes(t.value as string);
  const fail = (code = 'INVALID'): never => {
    throw new Error(code);
  };
  const check = (v: number) => {
    if (!Number.isFinite(v) || Math.abs(v) > MAX_ABS) fail('OUT_OF_RANGE');
    return v;
  };

  function parseExpr(): number {
    let v = parseTerm();
    while (isOp(peek(), '+', '-')) {
      const op = tokens[pos++].value;
      const r = parseTerm();
      v = check(op === '+' ? v + r : v - r);
    }
    return v;
  }

  function parseTerm(): number {
    let v = parsePower();
    while (isOp(peek(), '*', '/')) {
      const op = tokens[pos++].value;
      const r = parsePower();
      if (op === '/') {
        if (Math.abs(r) < EPS) fail('DIV_ZERO');
        v = check(v / r);
      } else {
        v = check(v * r);
      }
    }
    return v;
  }

  function parsePower(): number {
    const base = parseUnary();
    if (!isOp(peek(), '^')) return base;
    pos++;
    const exp = parsePower();
    if (Math.abs(base) < EPS && exp < 0) fail('DIV_ZERO');
    return check(Math.pow(base, exp));
  }

  function parseUnary(): number {
    const t = peek();
    if (t && t.type === 'func' && t.value === 'sqrt') {
      pos++;
      const v = parseUnary();
      if (v < -EPS) fail('SQRT_NEGATIVE');
      return Math.sqrt(Math.max(0, v));
    }
    return parsePostfix();
  }

  function parsePostfix(): number {
    let v = parsePrimary();
    while (peek() && peek().type === 'post' && peek().value === '!') {
      pos++;
      const n = Math.round(v);
      if (Math.abs(v - n) > EPS || n < 0 || n > MAX_FACTORIAL) fail('FACTORIAL');
      let f = 1;
      for (let i = 2; i <= n; i++) f *= i;
      v = f;
    }
    return v;
  }

  function parsePrimary(): number {
    const t = tokens[pos++];
    if (t && t.type === 'num' && Number.isInteger(t.value)) return t.value as number;
    if (t && t.type === 'paren' && t.value === '(') {
      const v = parseExpr();
      const close = tokens[pos++];
      if (!close || close.type !== 'paren' || close.value !== ')') fail();
      return v;
    }
    return fail();
  }

  const value = parseExpr();
  if (pos !== tokens.length) fail();
  return value;
}

// Readable form of the submitted tokens for the round_attempts research
// log, e.g. "(8÷(3−8÷3))". Only ever stored, never evaluated.
function tokensToText(tokens: Token[]): string {
  const symbols: Record<string, string> = { '*': '×', '/': '÷', '-': '−', sqrt: '√' };
  return tokens
    .slice(0, MAX_TOKENS)
    .map(t => {
      const v = String(t?.value ?? '?');
      return symbols[v] ?? v;
    })
    .join('')
    .slice(0, 200);
}

function isTwentyFour(value: number): boolean {
  return Math.abs(value - TARGET) < EPS;
}

Deno.serve(async req => {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, content-type'
  };
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: cors });

  try {
    const token = (req.headers.get('Authorization') ?? '').replace('Bearer ', '');
    if (!token) return reply({ error: 'missing bearer token' }, 401);

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

    const callerClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: `Bearer ${token}` } }
    });
    const {
      data: { user },
      error: userErr
    } = await callerClient.auth.getUser();
    if (userErr || !user) return reply({ error: 'unauthorized' }, 401);

    const db = createClient(supabaseUrl, serviceRoleKey);
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || 'status');

    const [{ data: profile }, { data: config }, { data: items }] = await Promise.all([
      db.from('profiles').select('classroom, is_admin, is_banned').eq('id', user.id).maybeSingle(),
      db.from('research_config').select('*').eq('id', true).single(),
      db.from('research_items').select('id, position, numbers').order('position')
    ]);
    if (!config) return reply({ error: 'research not set up' }, 500);

    const isAdmin = !!profile?.is_admin;
    const inClass = !!profile?.classroom && (config.classrooms as string[]).includes(profile.classroom);
    const eligible = !profile?.is_banned && (isAdmin || inClass);
    const open = !!config.is_open || isAdmin;
    const sittingNo: number = config.sitting_no;
    const total = (items ?? []).length;
    const limitS: number = config.time_per_item;

    const { data: mine } = await db
      .from('research_answers')
      .select('id, item_id, item_order, numbers, time_limit_s, issued_at, answered_at, outcome')
      .eq('user_id', user.id)
      .eq('sitting_no', sittingNo);
    const rows = mine ?? [];
    const answered = rows.filter(r => r.answered_at).length;
    const correct = rows.filter(r => r.outcome === 'correct').length;
    const done = total > 0 && answered >= total;

    if (action === 'status') {
      return reply({ eligible, open, sittingNo, total, answered, done, correct: done ? correct : undefined, timeSeconds: limitS });
    }

    if (!eligible || !open || total === 0) return reply({ error: 'not available' }, 403);

    const isOverdue = (r: { time_limit_s: number; issued_at: string }) =>
      r.time_limit_s > 0 && Date.now() - new Date(r.issued_at).getTime() > r.time_limit_s * 1000 + TIME_GRACE_MS;

    if (action === 'next') {
      // An item issued earlier but never answered (page closed, reload):
      // hand it back with whatever time it has left, or file it as
      // time_up if its time already ran out.
      const pending = rows.find(r => !r.answered_at);
      if (pending) {
        if (!isOverdue(pending)) {
          const leftS =
            pending.time_limit_s > 0
              ? Math.max(1, Math.round(pending.time_limit_s - (Date.now() - new Date(pending.issued_at).getTime()) / 1000))
              : 0;
          return reply({ answerId: pending.id, numbers: pending.numbers, timeSeconds: leftS, itemNo: pending.item_order, total });
        }
        await db
          .from('research_answers')
          .update({ answered_at: new Date().toISOString(), outcome: 'time_up', ms_taken: pending.time_limit_s * 1000 })
          .eq('id', pending.id)
          .is('answered_at', null);
        pending.answered_at = 'now';
      }

      const seen = new Set(rows.map(r => r.item_id));
      const left = (items ?? []).filter(i => !seen.has(i.id));
      if (!left.length) {
        const { data: fin } = await db
          .from('research_answers')
          .select('outcome')
          .eq('user_id', user.id)
          .eq('sitting_no', sittingNo);
        return reply({ done: true, total, correct: (fin ?? []).filter(r => r.outcome === 'correct').length });
      }

      // Items come in a different random order for each student.
      const item = left[Math.floor(Math.random() * left.length)];
      const { data: issued, error: insErr } = await db
        .from('research_answers')
        .insert({
          user_id: user.id,
          sitting_no: sittingNo,
          item_id: item.id,
          numbers: item.numbers,
          item_order: rows.length + 1,
          time_limit_s: limitS
        })
        .select('id')
        .single();
      if (insErr) return reply({ error: insErr.message }, 409);
      return reply({ answerId: issued.id, numbers: item.numbers, timeSeconds: limitS, itemNo: rows.length + 1, total });
    }

    if (action === 'answer') {
      const row = rows.find(r => r.id === Number(body.answerId));
      if (!row) return reply({ error: 'invalid item' }, 403);
      if (row.answered_at) return reply({ error: 'already answered' }, 400);

      const msTaken = Math.min(Date.now() - new Date(row.issued_at).getTime(), 2147483647);
      const tokens: Token[] = Array.isArray(body.tokens) ? body.tokens : [];
      let update: Record<string, unknown>;

      if (isOverdue(row)) {
        update = { outcome: 'time_up', ms_taken: row.time_limit_s * 1000, expression: tokens.length ? tokensToText(tokens) : null };
      } else if (body.skip || !tokens.length) {
        update = { outcome: 'skip', ms_taken: msTaken };
      } else {
        const submitted = tokens.filter(t => t.type === 'num').map(t => t.value as number).sort((a, b) => a - b);
        const issuedNums = [...(row.numbers as number[])].sort((a, b) => a - b);
        const numbersMatch = submitted.length === 4 && submitted.every((n, i) => n === issuedNums[i]);
        let value: number | null = null;
        let errorCode: string | null = numbersMatch ? null : 'NUMBERS_MISMATCH';
        if (numbersMatch) {
          try {
            value = evaluateTokens(tokens);
          } catch (e) {
            errorCode = e instanceof Error ? e.message : 'INVALID';
          }
        }
        update = {
          outcome: value === null ? 'invalid' : isTwentyFour(value) ? 'correct' : 'wrong',
          expression: tokensToText(tokens),
          value: value !== null && Number.isFinite(value) ? value : null,
          error_code: errorCode,
          ms_taken: msTaken
        };
      }

      const { data: saved } = await db
        .from('research_answers')
        .update({ ...update, answered_at: new Date().toISOString() })
        .eq('id', row.id)
        .is('answered_at', null)
        .select('id')
        .maybeSingle();
      if (!saved) return reply({ error: 'already answered' }, 400);
      return reply({ ok: true, done: answered + 1 >= total });
    }

    return reply({ error: 'unknown action' }, 400);
  } catch (e) {
    return reply({ error: String(e) }, 500);
  }
});
