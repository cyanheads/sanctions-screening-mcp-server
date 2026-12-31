/**
 * @fileoverview Test for the sanctions_vet_counterparty prompt — verifies it
 * sequences the tools and carries the decision-support framing.
 * @module tests/prompts/vet-counterparty.prompt.test
 */

import { describe, expect, it } from 'vitest';
import { vetCounterpartyPrompt } from '@/mcp-server/prompts/definitions/vet-counterparty.prompt.js';

describe('vetCounterpartyPrompt', () => {
  it('generates a workflow message referencing the screening tools', async () => {
    const args = vetCounterpartyPrompt.args!.parse({ name: 'Acme Corp' });
    const messages = await vetCounterpartyPrompt.generate(args);
    const text = messages[0]!.content.type === 'text' ? messages[0]!.content.text : '';
    expect(text).toContain('Acme Corp');
    expect(text).toContain('sanctions_resolve_entity');
    expect(text).toContain('sanctions_trace_ownership');
    expect(text).toContain('sanctions_screen_name');
    // The load-bearing framing must be present.
    expect(text).toMatch(/screening aid/i);
    expect(text).toMatch(/not a clearance/i);
  });

  it('never equates GLEIF parents and subsidiaries with beneficial owners', async () => {
    const args = vetCounterpartyPrompt.args!.parse({ name: 'Acme Corp' });
    const messages = await vetCounterpartyPrompt.generate(args);
    const text = messages[0]!.content.type === 'text' ? messages[0]!.content.text : '';
    expect(text).not.toMatch(/beneficial owner/i);
    expect(vetCounterpartyPrompt.description).not.toMatch(/beneficial owner/i);
    expect(text).toContain('No link shows who owns a company or gives a percentage');
    // A parent GLEIF does not name is reported as such, not read as "no parent".
    expect(text).toMatch(/reporting exception/i);
  });

  it('keeps consolidating parents apart from fund managers, funds, and head offices', async () => {
    const messages = await vetCounterpartyPrompt.generate({ name: 'Acme Corp' });
    const text = messages[0]!.content.type === 'text' ? messages[0]!.content.text : '';
    expect(text).toContain(
      'It returns accounting-consolidation parents and subsidiaries, and also fund managers, umbrella funds, master funds, and the head offices of international branches: relationshipType on each edge says which.',
    );
    expect(text).toContain('a manager, not a parent company');
    expect(text).toContain('vet a branch through its head office, which is the same legal entity');
    expect(text).toContain('parentStatus covers accounting consolidation alone');
    expect(text).toContain('say by which type of link the trace reached it');
    // Every link the trace returned, not one chain of consolidation, groups the hits.
    expect(text).not.toContain('accounting-consolidation parents and subsidiaries only');
    expect(text).not.toContain('accounting-consolidation chain');
  });

  it('says when to leave fund links out of a trace, carries that to each branch, and reports it', async () => {
    const messages = await vetCounterpartyPrompt.generate({ name: 'Acme Corp' });
    const text = messages[0]!.content.type === 'text' ? messages[0]!.content.text : '';
    expect(text).toContain(
      "For a group whose funds hide its subsidiaries, such as a bank's or an insurer's, set includeFundLinks to false; leave it true when the counterparty is itself a fund or a fund manager.",
    );
    expect(text).toContain(
      'with its lei, direction, depth, and any includeFundLinks, and screenNodes true',
    );
    expect(text).toContain('branches not traced, fund links left out, and hits not read');
  });

  it('summarizes what produced each match, a name or an identifier (#37, #56)', async () => {
    const args = vetCounterpartyPrompt.args!.parse({ name: 'Acme Corp' });
    const messages = await vetCounterpartyPrompt.generate(args);
    const text = messages[0]!.content.type === 'text' ? messages[0]!.content.text : '';
    expect(text).toMatch(/every other and transliterated name/i);
    expect(text).toMatch(/LEI and registration number/i);
    expect(text).toMatch(/from matchedOn/);
    expect(text).toMatch(/matchedIdentifiers and no matchedName came from an identifier alone/);
  });

  it('asks for a match type and score only where a hit carries them', async () => {
    const args = vetCounterpartyPrompt.args!.parse({ name: 'Acme Corp' });
    const messages = await vetCounterpartyPrompt.generate(args);
    const text = messages[0]!.content.type === 'text' ? messages[0]!.content.text : '';
    // An identifier-only hit has neither; a strict name match has a type and no score.
    expect(text).not.toMatch(/the match type and score,/);
    expect(text).toMatch(/for a name match its match type, and its score when approximate/);
    expect(text).toMatch(/an identifier match has neither/);
  });

  it('names every list of a hit in the summary, an OFAC party on both OFAC lists as one (#61)', async () => {
    const args = vetCounterpartyPrompt.args!.parse({ name: 'Acme Corp' });
    const messages = await vetCounterpartyPrompt.generate(args);
    const text = messages[0]!.content.type === 'text' ? messages[0]!.content.text : '';
    expect(text).toMatch(/every list in the hit's sources/);
    expect(text).toMatch(/one hit, not two/);
  });

  it('never asks for a fuzzy retry the empty strict screen has already run (#36)', async () => {
    const args = vetCounterpartyPrompt.args!.parse({ name: 'Acme Corp' });
    const messages = await vetCounterpartyPrompt.generate(args);
    const text = messages[0]!.content.type === 'text' ? messages[0]!.content.text : '';
    expect(text).not.toMatch(/retry with matchMode/i);
  });

  it('vets a successor of a retired LEI and reads an unloaded entity status as unknown (#94)', async () => {
    const messages = await vetCounterpartyPrompt.generate({ name: 'Acme Corp' });
    const text = messages[0]!.content.type === 'text' ? messages[0]!.content.text : '';
    expect(text).toContain('A retired, merged, or duplicate LEI may name successors');
    expect(text).toContain('a successor is the entity to vet');
    expect(text).toContain('entityStatusLoaded false says nothing about whether it has one');
  });

  it('weaves the jurisdiction into the workflow when provided', async () => {
    const args = vetCounterpartyPrompt.args!.parse({ name: 'Acme Corp', jurisdiction: 'US' });
    const messages = await vetCounterpartyPrompt.generate(args);
    const text = messages[0]!.content.type === 'text' ? messages[0]!.content.text : '';
    expect(text).toContain('US');
  });

  it('reads every page of a trace, then traces each branch it left out, and keeps the uncertainty', async () => {
    const messages = await vetCounterpartyPrompt.generate({ name: 'Acme Corp' });
    const text = messages[0]!.content.type === 'text' ? messages[0]!.content.text : '';
    expect(text).toContain('While hasMore is true, call it again with nextCursor as cursor');
    expect(text).toContain('Next, start a new trace from each entry in boundaries');
    expect(text).toContain(
      'skip a lei and direction already traced, and count a repeated edge once',
    );
    expect(text).toContain('invalid_cursor or stale_cursor');
    expect(text).toContain('can change between pages');
    expect(text).toContain('never proves that you have the whole ownership picture');
    // sanctions_trace_ownership no longer returns this field.
    expect(text).not.toContain('byteTargetExceeded');
    expect(text).toContain('sanctionsScreen.hasMore');
    expect(text).toContain('so a hit it adds was not necessarily cut off');
    expect(text).toContain(
      'a listing without the legal form that the trace counted as strong is approximate there',
    );
    expect(text).toContain('across every loaded list: leave sources unset');
    expect(text).toContain('official agency lists and Federal Register publications');
    expect(text).toContain('not proof of when the list last changed');
    expect(text).toContain('not endorsed or certified by the International Trade Administration');
  });

  it('keeps removed entries and lists that are not sanctions lists apart in the summary (#143)', async () => {
    const messages = await vetCounterpartyPrompt.generate({ name: 'Acme Corp' });
    const text = messages[0]!.content.type === 'text' ? messages[0]!.content.text : '';
    expect(text).toContain('ofacRemovals holds entries OFAC has removed from its lists');
    expect(text).toContain('never as current entries and never as a clearance');
    for (const code of ['eu_833', 'dhs_uflpa', 'dod_1260h', 'fincen_sm', 'mdb_debarred']) {
      expect(text).toContain(code);
    }
    expect(text).toContain('never call a party found only there sanctioned');
  });

  it('describes the jurisdiction argument as a country that includes its subdivisions (#36)', () => {
    const description = vetCounterpartyPrompt.args!.shape.jurisdiction.description ?? '';
    expect(description).toMatch(/subdivision/i);
    expect(description).toMatch(/US-DE/);
  });
});
