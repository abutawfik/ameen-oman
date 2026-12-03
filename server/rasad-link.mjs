/**
 * Rasad link: reads Rasad's change feed, scores each new hotel or car-rental event, and writes the decision
 * back to Rasad (validate, or flag for an analyst). Contract: rasad-v2/docs/integration/AL-AMEEN.md.
 *
 * Off unless these are set (the Keycloak client al-ameen-feed, roles FEED_CONSUMER + RISK_ENGINE):
 *   ALAMEEN_FEED_CLIENT_ID, ALAMEEN_FEED_CLIENT_SECRET, ALAMEEN_FEED_TOKEN_URL
 * Optional:
 *   RASAD_API_URL        default http://localhost:8080
 *   RASAD_LINK_SECTORS   default HTL,CAR
 *   RASAD_LINK_FROM      "head" (default: only events from now on) or a feed sequence number
 *
 * The rules are deliberately simple and explainable; every reason is shown in Al-Ameen and sent to Rasad.
 */

const FLAG_AT = 60;
const POLL_MS = 2000;
const KEEP = 200;
const CROSS_SECTOR_HOURS = 24;

const ISO3_TO_2 = { JOR: 'JO', IRQ: 'IQ', NGA: 'NG', SYR: 'SY', IRN: 'IR', AFG: 'AF', PAK: 'PK', YEM: 'YE', SOM: 'SO',
  RUS: 'RU', CHN: 'CN', IND: 'IN', EGY: 'EG', SAU: 'SA', ARE: 'AE', OMN: 'OM', GBR: 'GB', DEU: 'DE', USA: 'US',
  LBN: 'LB', SDN: 'SD', LBY: 'LY', UZB: 'UZ', BGD: 'BD', PHL: 'PH', MAR: 'MA', TUN: 'TN', DZA: 'DZ' };

const normal = (s) => (s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toUpperCase()
  .replace(/[^A-Z؀-ۿ ]/g, ' ').replace(/\s+/g, ' ').trim();
const tokens = (s) => new Set(normal(s).split(' ').filter((t) => t.length > 1));

export function startRasadLink({ watchlistRows, log = console }) {
  const cfg = {
    api: (process.env.RASAD_API_URL ?? 'http://localhost:8080').replace(/\/+$/, ''),
    tokenUrl: process.env.ALAMEEN_FEED_TOKEN_URL,
    clientId: process.env.ALAMEEN_FEED_CLIENT_ID,
    secret: process.env.ALAMEEN_FEED_CLIENT_SECRET,
    sectors: new Set((process.env.RASAD_LINK_SECTORS ?? 'HTL,CAR').split(',').map((s) => s.trim()).filter(Boolean)),
    from: process.env.RASAD_LINK_FROM ?? 'head',
  };
  const state = {
    enabled: Boolean(cfg.tokenUrl && cfg.clientId && cfg.secret),
    api: cfg.api, connected: false, lastSeq: null, lastPollAt: null, lastError: null,
    processed: 0, flagged: 0, validated: 0,
  };
  const assessments = [];            // newest first
  const byRef = new Map();           // rasadRef -> assessment
  const seen = new Map();            // personKey -> [{ sector, at, rasadRef }]

  const watchlist = watchlistRows.filter((r) => r.active !== 'false').map((r) => ({
    ref: r.designationRef || r.externalId,
    name: `${r.givenNames} ${r.surname}`,
    category: r.riskCategory,
    doc: normal(r.docNumber).replace(/ /g, ''),
    nat: ISO3_TO_2[r.nationality] ?? r.nationality,
    names: [`${r.givenNames} ${r.surname}`, ...(r.aliases ? r.aliases.split(';') : [])].map(tokens).filter((t) => t.size),
  }));

  let token = null;
  async function accessToken() {
    if (token && token.until > Date.now()) return token.value;
    const res = await fetch(cfg.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: cfg.clientId, client_secret: cfg.secret }),
    });
    if (!res.ok) throw new Error(`Keycloak token ${res.status}`);
    const t = await res.json();
    token = { value: t.access_token, until: Date.now() + (t.expires_in - 30) * 1000 };
    return token.value;
  }

  async function rasad(pathname, init = {}) {
    const res = await fetch(cfg.api + pathname, {
      ...init,
      headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json', ...init.headers },
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) token = null;
    return { status: res.status, body };
  }

  /** Every rule that fires adds points and a reason. */
  function score(event, people) {
    const reasons = [];
    let points = 10;
    const add = (n, code, text) => { points += n; reasons.push({ code, points: n, text }); };
    const now = Date.parse(event.occurredAt ?? event.receivedAt) || Date.now();

    for (const p of people) {
      const doc = normal(p.docNumber).replace(/ /g, '');
      const name = tokens(`${p.fullNameEn ?? ''} ${p.fullNameAr ?? ''}`);
      for (const w of watchlist) {
        if (doc && doc === w.doc) {
          add(70, 'WATCHLIST_DOC_MATCH', `${p.fullNameEn ?? 'Person'}: document matches ${w.ref} (${w.category})`);
        } else if (name.size >= 2 && w.names.some((n) => [...n].every((t) => name.has(t)))) {
          const sameNat = !p.nationality || !w.nat || p.nationality === w.nat;
          add(sameNat ? 55 : 35, 'WATCHLIST_NAME_MATCH',
            `${p.fullNameEn ?? 'Person'}: name matches ${w.name}, ${w.ref} (${w.category})${sameNat ? '' : ', different nationality'}`);
        }
      }
      for (const s of seen.get(p.personKey) ?? []) {
        if (s.sector !== event.sector && Math.abs(now - s.at) <= CROSS_SECTOR_HOURS * 3600e3) {
          add(25, 'CROSS_SECTOR', `${p.fullNameEn ?? 'Person'} also seen in ${s.sector} (${s.rasadRef}) within ${CROSS_SECTOR_HOURS} h`);
          break;
        }
      }
    }
    return { score: Math.min(100, points), reasons };
  }

  async function assess(item) {
    const { event, participants = [] } = item.message ?? {};
    if (!event || !cfg.sectors.has(event.sector)) return;
    const people = participants.filter((p) => p.personKey);
    const { score: riskScore, reasons } = score(event, people);
    const decision = riskScore >= FLAG_AT ? 'flag' : 'validate';
    const top = [...reasons].sort((a, b) => b.points - a.points)[0];
    const a = {
      id: `ALM-${item.seq}`, seq: item.seq, rasadRef: event.rasadRef, eventCode: event.eventCode, sector: event.sector,
      orgCode: event.orgCode, occurredAt: event.occurredAt, receivedAt: item.recordedAt,
      people: people.map((p) => ({ name: p.fullNameEn ?? p.fullNameAr ?? '—', nationality: p.nationality, role: p.role })),
      riskScore, reasons, decision, reasonCode: top?.code ?? 'NO_RULE_MATCHED',
      rasadStatus: event.status, writeBack: 'pending', assessedAt: new Date().toISOString(),
    };
    const at = Date.parse(event.occurredAt) || Date.now();
    for (const p of people) {
      const list = seen.get(p.personKey) ?? [];
      list.push({ sector: event.sector, at, rasadRef: event.rasadRef });
      seen.set(p.personKey, list.slice(-20));
    }
    assessments.unshift(a);
    byRef.set(a.rasadRef, a);
    if (assessments.length > KEEP) byRef.delete(assessments.pop().rasadRef);
    state.processed++;

    const note = reasons.map((r) => r.text).join('; ') || 'No risk rule matched';
    const res = await rasad(`/api/v1/events/${encodeURIComponent(a.rasadRef)}/decisions`, {
      method: 'POST',
      body: JSON.stringify({ decision, reasonCode: a.reasonCode, riskScore, externalRef: a.id, note: note.slice(0, 1000) }),
    });
    if (res.status < 300) {
      a.writeBack = 'sent';
      a.rasadStatus = res.body.toStatus ?? res.body.status ?? (decision === 'flag' ? 'flagged' : 'validated');
      state[decision === 'flag' ? 'flagged' : 'validated']++;
    } else {
      a.writeBack = `failed: ${res.status} ${res.body.code ?? ''}`.trim();
    }
    log.log(`  Rasad ${a.rasadRef} ${a.eventCode} score ${riskScore} → ${decision} (${a.writeBack})`);
  }

  async function poll() {
    try {
      if (state.lastSeq === null) {
        if (cfg.from === 'head') {
          const r = await rasad('/api/v1/feed?after=0&limit=1');
          if (r.status !== 200) throw new Error(`feed ${r.status} ${r.body.code ?? ''}`);
          state.lastSeq = r.body.headSeq ?? 0;
        } else {
          state.lastSeq = Number(cfg.from) || 0;
        }
      }
      const r = await rasad(`/api/v1/feed?after=${state.lastSeq}&limit=200`);
      if (r.status !== 200) throw new Error(`feed ${r.status} ${r.body.code ?? ''}`);
      for (const item of r.body.items ?? []) {
        if (item.change === 'event.created') await assess(item);
        else if (item.change === 'event.status_changed') {
          const a = byRef.get(item.message?.event?.rasadRef);
          if (a) a.rasadStatus = item.message.event.status ?? a.rasadStatus;
        }
        state.lastSeq = item.seq;
      }
      state.connected = true;
      state.lastError = null;
      state.lastPollAt = new Date().toISOString();
      setTimeout(poll, r.body.hasMore ? 0 : POLL_MS);
    } catch (e) {
      state.connected = false;
      state.lastError = String(e.message ?? e);
      setTimeout(poll, POLL_MS * 3);
    }
  }

  if (state.enabled) {
    log.log(`    Rasad link: reading ${cfg.api}/api/v1/feed (sectors ${[...cfg.sectors].join(', ')})`);
    poll();
  } else {
    log.log('    Rasad link: off (set ALAMEEN_FEED_CLIENT_ID / _SECRET / _TOKEN_URL)');
  }

  return {
    status: () => ({ ...state, flagAt: FLAG_AT, sectors: [...cfg.sectors], watchlistSize: watchlist.length }),
    assessments: (limit = 50) => assessments.slice(0, limit),
  };
}
