/**
 * Unit tests for EmailDeliverabilityRepository (pool-mocked, no DB).
 *
 * Covers every public method's SQL query structure, parameter binding,
 * row mapping, conflict/expiry/bounce-ratio handling, migration column
 * alignment, and pool error propagation.
 */
import { Pool, QueryResult } from 'pg';
import {
  BounceEvent,
  BounceEventInput,
  DomainDeliverability,
  EmailDeliverabilityRepository,
  EmailSuppression,
} from './emailDeliverabilityRepository';

function makeDomainRow(overrides: Partial<DomainDeliverability> = {}): DomainDeliverability {
  return {
    id: 'dom-uuid-1',
    domain: 'example.com',
    provider: 'sendgrid',
    dkim_status: 'pass',
    spf_status: 'pass',
    dmarc_status: 'pass',
    dmarc_policy: 'reject',
    aligned: true,
    sent_count: 100,
    bounce_count: 2,
    complaint_count: 1,
    block_count: 0,
    bounce_ratio: 0.02,
    last_sent_at: new Date('2026-01-01T10:00:00Z'),
    last_bounce_at: new Date('2026-01-01T09:00:00Z'),
    last_alarm_at: null,
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-01T10:00:00Z'),
    ...overrides,
  };
}

function makeSuppressionRow(overrides: Partial<EmailSuppression> = {}): EmailSuppression {
  return {
    id: 'sup-uuid-1',
    email: 'bounced@example.com',
    reason: 'hard_bounce',
    bounce_event_id: 'bev-uuid-1',
    created_at: new Date('2026-01-01T00:00:00Z'),
    expires_at: new Date('2027-01-01T00:00:00Z'),
    ...overrides,
  };
}

function makeBounceEventRow(overrides: Partial<BounceEvent> = {}): BounceEvent {
  return {
    id: 'bev-uuid-1',
    email: 'bounced@example.com',
    domain: 'example.com',
    provider: 'sendgrid',
    bounce_type: 'hard_bounce',
    status_code: '550 5.1.1',
    provider_event_id: 'sg-evt-123',
    raw_payload: { event: 'bounce', reason: '550 user unknown' },
    ingested_at: new Date('2026-01-01T10:00:00Z'),
    ...overrides,
  };
}

function createFakePool(): { pool: Pool; query: jest.Mock } {
  const query = jest.fn();
  return { pool: { query } as unknown as Pool, query };
}

function makeQueryResult<T>(rows: T[], rowCount: number | null = rows.length): QueryResult<T> {
  return {
    rows,
    rowCount,
    command: '',
    oid: 0,
    fields: [],
  };
}

describe('EmailDeliverabilityRepository', () => {
  let pool: Pool;
  let query: jest.Mock;
  let repo: EmailDeliverabilityRepository;

  beforeEach(() => {
    ({ pool, query } = createFakePool());
    repo = new EmailDeliverabilityRepository(pool);
  });

  // -------------------------------------------------------------------------
  // Domain deliverability
  // -------------------------------------------------------------------------

  describe('upsertDomain', () => {
    it('inserts or updates domain with full alignment fields and returns mapped row', async () => {
      const row = makeDomainRow();
      query.mockResolvedValueOnce(makeQueryResult([row]));

      const result = await repo.upsertDomain('example.com', 'sendgrid', {
        dkim_status: 'pass',
        spf_status: 'pass',
        dmarc_status: 'pass',
        dmarc_policy: 'reject',
        aligned: true,
      });

      expect(result).toEqual(row);
      expect(query).toHaveBeenCalledTimes(1);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toContain('INSERT INTO email_deliverability_domains');
      expect(sql).toContain(
        '(domain, provider, dkim_status, spf_status, dmarc_status, dmarc_policy, aligned)',
      );
      expect(sql).toContain('ON CONFLICT (domain) DO UPDATE SET');
      expect(sql).toContain('provider = EXCLUDED.provider');
      expect(sql).toContain(
        'dkim_status = COALESCE(EXCLUDED.dkim_status, email_deliverability_domains.dkim_status)',
      );
      expect(sql).toContain(
        'spf_status = COALESCE(EXCLUDED.spf_status, email_deliverability_domains.spf_status)',
      );
      expect(sql).toContain(
        'dmarc_status = COALESCE(EXCLUDED.dmarc_status, email_deliverability_domains.dmarc_status)',
      );
      expect(sql).toContain(
        'dmarc_policy = COALESCE(EXCLUDED.dmarc_policy, email_deliverability_domains.dmarc_policy)',
      );
      expect(sql).toContain(
        'aligned = COALESCE(EXCLUDED.aligned, email_deliverability_domains.aligned)',
      );
      expect(sql).toContain('RETURNING *');
      expect(params).toEqual([
        'example.com',
        'sendgrid',
        'pass',
        'pass',
        'pass',
        'reject',
        true,
      ]);
    });

    it('defaults omitted alignment fields to null and aligned to false', async () => {
      const row = makeDomainRow({
        dkim_status: null,
        spf_status: null,
        dmarc_status: null,
        dmarc_policy: null,
        aligned: false,
      });
      query.mockResolvedValueOnce(makeQueryResult([row]));

      const result = await repo.upsertDomain('example.com', 'ses');

      expect(result).toEqual(row);
      expect(query.mock.calls[0][1]).toEqual([
        'example.com',
        'ses',
        null,
        null,
        null,
        null,
        false,
      ]);
    });

    it('propagates pool errors', async () => {
      query.mockRejectedValueOnce(new Error('connection lost'));

      await expect(repo.upsertDomain('example.com', 'sendgrid')).rejects.toThrow(
        'connection lost',
      );
    });
  });

  describe('findByDomain', () => {
    it('returns the matching domain record', async () => {
      const row = makeDomainRow();
      query.mockResolvedValueOnce(makeQueryResult([row]));

      const result = await repo.findByDomain('example.com');

      expect(result).toEqual(row);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toContain('SELECT * FROM email_deliverability_domains WHERE domain = $1');
      expect(params).toEqual(['example.com']);
    });

    it('returns null when domain is not found', async () => {
      query.mockResolvedValueOnce(makeQueryResult([]));

      const result = await repo.findByDomain('missing.example.com');

      expect(result).toBeNull();
    });

    it('propagates pool errors', async () => {
      query.mockRejectedValueOnce(new Error('query timeout'));

      await expect(repo.findByDomain('example.com')).rejects.toThrow('query timeout');
    });
  });

  describe('recordSend', () => {
    it('increments sent_count, recalculates bounce_ratio safely, and updates last_sent_at', async () => {
      query.mockResolvedValueOnce(makeQueryResult([], 1));

      await repo.recordSend('example.com');

      expect(query).toHaveBeenCalledTimes(1);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toContain('UPDATE email_deliverability_domains');
      expect(sql).toContain('sent_count = sent_count + 1');
      expect(sql).toContain(
        'bounce_ratio = CAST(bounce_count AS DOUBLE PRECISION) / NULLIF(sent_count + 1, 0)',
      );
      expect(sql).toContain('last_sent_at = NOW()');
      expect(sql).toContain('WHERE domain = $1');
      expect(params).toEqual(['example.com']);
    });

    it('propagates pool errors', async () => {
      query.mockRejectedValueOnce(new Error('db write failed'));

      await expect(repo.recordSend('example.com')).rejects.toThrow('db write failed');
    });
  });

  describe('recordBounce', () => {
    it('increments bounce_count, recalculates bounce_ratio with NULLIF, and updates last_bounce_at', async () => {
      query.mockResolvedValueOnce(makeQueryResult([], 1));

      await repo.recordBounce('example.com');

      expect(query).toHaveBeenCalledTimes(1);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toContain('UPDATE email_deliverability_domains');
      expect(sql).toContain('bounce_count = bounce_count + 1');
      expect(sql).toContain(
        'bounce_ratio = CAST(bounce_count + 1 AS DOUBLE PRECISION) / NULLIF(sent_count, 0)',
      );
      expect(sql).toContain('last_bounce_at = NOW()');
      expect(sql).toContain('WHERE domain = $1');
      expect(params).toEqual(['example.com']);
    });

    it('propagates pool errors', async () => {
      query.mockRejectedValueOnce(new Error('deadlock detected'));

      await expect(repo.recordBounce('example.com')).rejects.toThrow('deadlock detected');
    });
  });

  describe('recordComplaint', () => {
    it('increments complaint_count for the domain', async () => {
      query.mockResolvedValueOnce(makeQueryResult([], 1));

      await repo.recordComplaint('example.com');

      expect(query).toHaveBeenCalledTimes(1);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toContain('UPDATE email_deliverability_domains');
      expect(sql).toContain('complaint_count = complaint_count + 1');
      expect(sql).toContain('WHERE domain = $1');
      expect(params).toEqual(['example.com']);
    });

    it('propagates pool errors', async () => {
      query.mockRejectedValueOnce(new Error('complaint update error'));

      await expect(repo.recordComplaint('example.com')).rejects.toThrow(
        'complaint update error',
      );
    });
  });

  describe('recordBlock', () => {
    it('increments block_count for the domain', async () => {
      query.mockResolvedValueOnce(makeQueryResult([], 1));

      await repo.recordBlock('example.com');

      expect(query).toHaveBeenCalledTimes(1);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toContain('UPDATE email_deliverability_domains');
      expect(sql).toContain('block_count = block_count + 1');
      expect(sql).toContain('WHERE domain = $1');
      expect(params).toEqual(['example.com']);
    });

    it('propagates pool errors', async () => {
      query.mockRejectedValueOnce(new Error('block update error'));

      await expect(repo.recordBlock('example.com')).rejects.toThrow('block update error');
    });
  });

  describe('recordAlignment', () => {
    it('updates alignment columns with COALESCE and explicit aligned flag', async () => {
      query.mockResolvedValueOnce(makeQueryResult([], 1));

      await repo.recordAlignment('example.com', {
        dkim_status: 'pass',
        spf_status: 'fail',
        dmarc_status: 'fail',
        dmarc_policy: 'quarantine',
        aligned: false,
      });

      expect(query).toHaveBeenCalledTimes(1);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toContain('UPDATE email_deliverability_domains');
      expect(sql).toContain('dkim_status = COALESCE($2, dkim_status)');
      expect(sql).toContain('spf_status = COALESCE($3, spf_status)');
      expect(sql).toContain('dmarc_status = COALESCE($4, dmarc_status)');
      expect(sql).toContain('dmarc_policy = COALESCE($5, dmarc_policy)');
      expect(sql).toContain('aligned = $6');
      expect(sql).toContain('WHERE domain = $1');
      expect(params).toEqual([
        'example.com',
        'pass',
        'fail',
        'fail',
        'quarantine',
        false,
      ]);
    });

    it('passes null for omitted optional status fields so COALESCE preserves existing values', async () => {
      query.mockResolvedValueOnce(makeQueryResult([], 1));

      await repo.recordAlignment('example.com', { aligned: true });

      expect(query.mock.calls[0][1]).toEqual([
        'example.com',
        null,
        null,
        null,
        null,
        true,
      ]);
    });

    it('propagates pool errors', async () => {
      query.mockRejectedValueOnce(new Error('alignment update failed'));

      await expect(
        repo.recordAlignment('example.com', { aligned: false }),
      ).rejects.toThrow('alignment update failed');
    });
  });

  describe('markAlarmRaised', () => {
    it('sets last_alarm_at to NOW() for the domain', async () => {
      query.mockResolvedValueOnce(makeQueryResult([], 1));

      await repo.markAlarmRaised('example.com');

      expect(query).toHaveBeenCalledTimes(1);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toContain(
        'UPDATE email_deliverability_domains SET last_alarm_at = NOW() WHERE domain = $1',
      );
      expect(params).toEqual(['example.com']);
    });

    it('propagates pool errors', async () => {
      query.mockRejectedValueOnce(new Error('alarm update failed'));

      await expect(repo.markAlarmRaised('example.com')).rejects.toThrow(
        'alarm update failed',
      );
    });
  });

  describe('listAlignmentFailures', () => {
    it('queries unaligned domains outside the default 24-hour alarm cooldown ordered by bounce_ratio DESC', async () => {
      const failed = makeDomainRow({ domain: 'fail.example.com', aligned: false, bounce_ratio: 0.15 });
      query.mockResolvedValueOnce(makeQueryResult([failed]));

      const result = await repo.listAlignmentFailures();

      expect(result).toEqual([failed]);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toContain('SELECT * FROM email_deliverability_domains');
      expect(sql).toContain('WHERE aligned = FALSE');
      expect(sql).toContain('last_alarm_at IS NULL');
      expect(sql).toContain('last_alarm_at < NOW() - CAST($1 AS INTERVAL)');
      expect(sql).toContain('ORDER BY bounce_ratio DESC');
      expect(params).toEqual(['24 hours']);
    });

    it('uses a custom alarmCooldownHours interval parameter', async () => {
      query.mockResolvedValueOnce(makeQueryResult([]));

      const result = await repo.listAlignmentFailures(6);

      expect(result).toEqual([]);
      expect(query.mock.calls[0][1]).toEqual(['6 hours']);
    });

    it('propagates pool errors', async () => {
      query.mockRejectedValueOnce(new Error('alignment query failed'));

      await expect(repo.listAlignmentFailures()).rejects.toThrow('alignment query failed');
    });
  });

  describe('listHighBounceRatioDomains', () => {
    it('queries domains with sent_count > 0 and bounce_ratio >= threshold ordered by bounce_ratio DESC', async () => {
      const high = makeDomainRow({ domain: 'bouncy.example.com', sent_count: 200, bounce_ratio: 0.12 });
      const med = makeDomainRow({ domain: 'warn.example.com', sent_count: 100, bounce_ratio: 0.05 });
      query.mockResolvedValueOnce(makeQueryResult([high, med]));

      const result = await repo.listHighBounceRatioDomains(0.05);

      expect(result).toEqual([high, med]);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toContain('SELECT * FROM email_deliverability_domains');
      expect(sql).toContain('WHERE sent_count > 0 AND bounce_ratio >= $1');
      expect(sql).toContain('ORDER BY bounce_ratio DESC');
      expect(params).toEqual([0.05]);
    });

    it('returns an empty array when no domains exceed the threshold', async () => {
      query.mockResolvedValueOnce(makeQueryResult([]));

      const result = await repo.listHighBounceRatioDomains(0.25);

      expect(result).toEqual([]);
      expect(query.mock.calls[0][1]).toEqual([0.25]);
    });

    it('propagates pool errors', async () => {
      query.mockRejectedValueOnce(new Error('bounce ratio query failed'));

      await expect(repo.listHighBounceRatioDomains(0.05)).rejects.toThrow(
        'bounce ratio query failed',
      );
    });
  });

  // -------------------------------------------------------------------------
  // Suppressions
  // -------------------------------------------------------------------------

  describe('isSuppressed', () => {
    it('returns true when an active (permanent or non-expired) suppression exists', async () => {
      query.mockResolvedValueOnce(makeQueryResult([{ '?column?': 1 }], 1));

      const result = await repo.isSuppressed('bounced@example.com');

      expect(result).toBe(true);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toContain('SELECT 1 FROM email_suppressions');
      expect(sql).toContain('WHERE email = $1');
      expect(sql).toContain('AND (expires_at IS NULL OR expires_at > NOW())');
      expect(sql).toContain('LIMIT 1');
      expect(params).toEqual(['bounced@example.com']);
    });

    it('returns false when no active suppression exists (rowCount is 0)', async () => {
      query.mockResolvedValueOnce(makeQueryResult([], 0));

      const result = await repo.isSuppressed('clean@example.com');

      expect(result).toBe(false);
    });

    it('returns false when rowCount is null', async () => {
      query.mockResolvedValueOnce(makeQueryResult([], null));

      const result = await repo.isSuppressed('clean@example.com');

      expect(result).toBe(false);
    });

    it('propagates pool errors', async () => {
      query.mockRejectedValueOnce(new Error('suppression check failed'));

      await expect(repo.isSuppressed('bounced@example.com')).rejects.toThrow(
        'suppression check failed',
      );
    });
  });

  describe('addSuppression', () => {
    it('inserts a suppression with bounce_event_id and expires_at and handles conflicts with DO NOTHING', async () => {
      const expiresAt = new Date('2027-01-01T00:00:00Z');
      const row = makeSuppressionRow({ expires_at: expiresAt });
      query.mockResolvedValueOnce(makeQueryResult([row]));

      const result = await repo.addSuppression({
        email: 'bounced@example.com',
        reason: 'hard_bounce',
        bounce_event_id: 'bev-uuid-1',
        expires_at: expiresAt,
      });

      expect(result).toEqual(row);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toContain(
        'INSERT INTO email_suppressions (email, reason, bounce_event_id, expires_at)',
      );
      expect(sql).toContain('ON CONFLICT (email, reason) DO NOTHING');
      expect(sql).toContain('RETURNING *');
      expect(params).toEqual([
        'bounced@example.com',
        'hard_bounce',
        'bev-uuid-1',
        expiresAt,
      ]);
    });

    it('defaults omitted bounce_event_id and expires_at to null', async () => {
      const row = makeSuppressionRow({
        reason: 'manual',
        bounce_event_id: null,
        expires_at: null,
      });
      query.mockResolvedValueOnce(makeQueryResult([row]));

      const result = await repo.addSuppression({
        email: 'bounced@example.com',
        reason: 'manual',
      });

      expect(result).toEqual(row);
      expect(query.mock.calls[0][1]).toEqual([
        'bounced@example.com',
        'manual',
        null,
        null,
      ]);
    });

    it('returns undefined when ON CONFLICT DO NOTHING suppresses a duplicate (email, reason) pair', async () => {
      query.mockResolvedValueOnce(makeQueryResult([], 0));

      const result = await repo.addSuppression({
        email: 'bounced@example.com',
        reason: 'hard_bounce',
      });

      expect(result).toBeUndefined();
    });

    it('propagates pool errors', async () => {
      query.mockRejectedValueOnce(new Error('suppression insert failed'));

      await expect(
        repo.addSuppression({ email: 'bounced@example.com', reason: 'spam_complaint' }),
      ).rejects.toThrow('suppression insert failed');
    });
  });

  describe('removeSuppression', () => {
    it('deletes all suppressions for the given email', async () => {
      query.mockResolvedValueOnce(makeQueryResult([], 2));

      await repo.removeSuppression('bounced@example.com');

      expect(query).toHaveBeenCalledTimes(1);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toContain('DELETE FROM email_suppressions WHERE email = $1');
      expect(params).toEqual(['bounced@example.com']);
    });

    it('propagates pool errors', async () => {
      query.mockRejectedValueOnce(new Error('delete failed'));

      await expect(repo.removeSuppression('bounced@example.com')).rejects.toThrow(
        'delete failed',
      );
    });
  });

  describe('listSuppressions', () => {
    it('returns active suppressions filtered by expiry and ordered by created_at DESC', async () => {
      const sup1 = makeSuppressionRow({ id: 'sup-2', reason: 'spam_complaint' });
      const sup2 = makeSuppressionRow({ id: 'sup-1', reason: 'hard_bounce', expires_at: null });
      query.mockResolvedValueOnce(makeQueryResult([sup1, sup2]));

      const result = await repo.listSuppressions('bounced@example.com');

      expect(result).toEqual([sup1, sup2]);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toContain('SELECT * FROM email_suppressions');
      expect(sql).toContain('WHERE email = $1');
      expect(sql).toContain('AND (expires_at IS NULL OR expires_at > NOW())');
      expect(sql).toContain('ORDER BY created_at DESC');
      expect(params).toEqual(['bounced@example.com']);
    });

    it('returns an empty array when no active suppressions exist', async () => {
      query.mockResolvedValueOnce(makeQueryResult([]));

      const result = await repo.listSuppressions('clean@example.com');

      expect(result).toEqual([]);
    });

    it('propagates pool errors', async () => {
      query.mockRejectedValueOnce(new Error('list suppressions failed'));

      await expect(repo.listSuppressions('bounced@example.com')).rejects.toThrow(
        'list suppressions failed',
      );
    });
  });

  // -------------------------------------------------------------------------
  // Bounce events
  // -------------------------------------------------------------------------

  describe('insertBounceEvent', () => {
    it('inserts a bounce event with serialized raw_payload and deduplication conflict clause', async () => {
      const payload = { event: 'bounce', reason: '550 user unknown' };
      const input: BounceEventInput = {
        email: 'bounced@example.com',
        domain: 'example.com',
        provider: 'sendgrid',
        bounce_type: 'hard_bounce',
        status_code: '550 5.1.1',
        provider_event_id: 'sg-evt-123',
        raw_payload: payload,
      };
      const row = makeBounceEventRow();
      query.mockResolvedValueOnce(makeQueryResult([row]));

      const result = await repo.insertBounceEvent(input);

      expect(result).toEqual(row);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toContain(
        'INSERT INTO email_bounce_events (email, domain, provider, bounce_type, status_code, provider_event_id, raw_payload)',
      );
      expect(sql).toContain(
        'ON CONFLICT (provider, provider_event_id) WHERE provider_event_id IS NOT NULL DO NOTHING',
      );
      expect(sql).toContain('RETURNING *');
      expect(params).toEqual([
        'bounced@example.com',
        'example.com',
        'sendgrid',
        'hard_bounce',
        '550 5.1.1',
        'sg-evt-123',
        JSON.stringify(payload),
      ]);
    });

    it('defaults omitted optional fields (status_code, provider_event_id, raw_payload) to null', async () => {
      const row = makeBounceEventRow({
        status_code: null,
        provider_event_id: null,
        raw_payload: null,
      });
      query.mockResolvedValueOnce(makeQueryResult([row]));

      const result = await repo.insertBounceEvent({
        email: 'soft@example.com',
        domain: 'example.com',
        provider: 'smtp',
        bounce_type: 'soft_bounce',
      });

      expect(result).toEqual(row);
      expect(query.mock.calls[0][1]).toEqual([
        'soft@example.com',
        'example.com',
        'smtp',
        'soft_bounce',
        null,
        null,
        null,
      ]);
    });

    it('returns undefined when a duplicate (provider, provider_event_id) event is ignored', async () => {
      query.mockResolvedValueOnce(makeQueryResult([], 0));

      const result = await repo.insertBounceEvent({
        email: 'bounced@example.com',
        domain: 'example.com',
        provider: 'sendgrid',
        bounce_type: 'hard_bounce',
        provider_event_id: 'sg-evt-dup',
      });

      expect(result).toBeUndefined();
    });

    it('propagates pool errors', async () => {
      query.mockRejectedValueOnce(new Error('bounce insert failed'));

      await expect(
        repo.insertBounceEvent({
          email: 'bounced@example.com',
          domain: 'example.com',
          provider: 'sendgrid',
          bounce_type: 'hard_bounce',
        }),
      ).rejects.toThrow('bounce insert failed');
    });
  });

  describe('listBounceEvents', () => {
    it('queries bounce events for an email in reverse chronological order with default limit 50', async () => {
      const ev1 = makeBounceEventRow({ id: 'bev-2' });
      const ev2 = makeBounceEventRow({ id: 'bev-1' });
      query.mockResolvedValueOnce(makeQueryResult([ev1, ev2]));

      const result = await repo.listBounceEvents('bounced@example.com');

      expect(result).toEqual([ev1, ev2]);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toContain('SELECT * FROM email_bounce_events');
      expect(sql).toContain('WHERE email = $1');
      expect(sql).toContain('ORDER BY ingested_at DESC');
      expect(sql).toContain('LIMIT $2');
      expect(params).toEqual(['bounced@example.com', 50]);
    });

    it('passes a custom limit parameter', async () => {
      query.mockResolvedValueOnce(makeQueryResult([]));

      const result = await repo.listBounceEvents('bounced@example.com', 10);

      expect(result).toEqual([]);
      expect(query.mock.calls[0][1]).toEqual(['bounced@example.com', 10]);
    });

    it('propagates pool errors', async () => {
      query.mockRejectedValueOnce(new Error('bounce list failed'));

      await expect(repo.listBounceEvents('bounced@example.com')).rejects.toThrow(
        'bounce list failed',
      );
    });
  });
});
