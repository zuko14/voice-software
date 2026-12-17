import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentSpec } from '../../src/contracts/agent-spec.ts';
import { missionOf, resolveNode, type FlowState } from '../../src/voice/flow.ts';

const node = (id: string, over: Record<string, unknown> = {}) => ({ id, goal: `goal ${id}`, ...over });

function specWith(flow: unknown[]) {
  return AgentSpec.parse({
    spec_version: 1,
    persona: { name: 'Ira', role: 'AI assistant', style: 'warm' },
    business: { name: 'Pace Creators', summary: 'Dance academy' },
    languages: ['en-IN'],
    voices: {},
    fields: [],
    missions: [
      { id: 'invite', label: 'Invite', direction: 'outbound', purpose: 'promotional', objective: 'Invite', flow, outcomes: ['callback'] },
      { id: 'answer', label: 'Answer', direction: 'inbound', purpose: 'service', objective: 'Answer', flow: [node('hello')], outcomes: ['callback'], default_inbound: true },
    ],
    lines: {},
    outcomes: [{ key: 'callback', label: 'Callback', win: false }],
    policies: {},
    transfer: { enabled: false, to: null, when: [] },
  });
}

const state = (over: Partial<FlowState> = {}): FlowState => ({ fields: {}, asks: {}, visited: new Set(), direction: 'outbound', ...over });

const flow = [
  node('greet'),
  node('name', { collects: ['name'] }),
  node('city', { collects: ['city'] }),
  node('budget', { collects: ['budget'] }),
  node('book', { collects: ['slot'], when: [{ op: 'known', field: 'budget' }] }),
];
const mission = () => specWith(flow).missions[0]!;

test('missionOf finds a mission by id and throws on an unknown id', () => {
  const spec = specWith(flow);
  assert.equal(missionOf(spec, 'answer').id, 'answer');
  assert.throws(() => missionOf(spec, 'collections'), /collections/);
});

test('resolveNode returns the first incomplete node', () => {
  assert.equal(resolveNode(mission(), state())!.id, 'greet');
  assert.equal(resolveNode(mission(), state({ visited: new Set(['greet']) }))!.id, 'name');
});

test('a node without fields is complete only when visited', () => {
  assert.equal(resolveNode(mission(), state({ fields: { name: 'Ravi' } }))!.id, 'greet');
});

test('three answers in one sentence skip three nodes', () => {
  const s = state({ visited: new Set(['greet']), fields: { name: 'Ravi', city: 'Hyderabad', budget: '5000' } });
  assert.equal(resolveNode(mission(), s)!.id, 'book');
});

test('a node is skipped after max_asks, and not before', () => {
  const base = { visited: new Set(['greet']), fields: { name: 'Ravi' } };
  assert.equal(resolveNode(mission(), state({ ...base, asks: { city: 1 } }))!.id, 'city');
  assert.equal(resolveNode(mission(), state({ ...base, asks: { city: 2 } }))!.id, 'budget');
});

test('max_asks of the node is used, not a fixed number', () => {
  const m = specWith([node('q', { collects: ['a'], max_asks: 4 }), node('z')]).missions[0]!;
  assert.equal(resolveNode(m, state({ asks: { a: 3 } }))!.id, 'q');
  assert.equal(resolveNode(m, state({ asks: { a: 4 } }))!.id, 'z');
});

test('a node with several fields needs every field known or asked out', () => {
  const m = specWith([node('both', { collects: ['a', 'b'] }), node('z')]).missions[0]!;
  assert.equal(resolveNode(m, state({ fields: { a: '1' } }))!.id, 'both');
  assert.equal(resolveNode(m, state({ fields: { a: '1' }, asks: { b: 2 } }))!.id, 'z');
  assert.equal(resolveNode(m, state({ fields: { a: '1', b: '2' } }))!.id, 'z');
});

test('a node whose conditions do not hold is skipped', () => {
  const all = { visited: new Set(['greet']), fields: { name: 'R', city: 'H' } };
  assert.equal(resolveNode(mission(), state({ ...all, asks: { budget: 2 } })), null, 'book needs budget known');
  assert.equal(resolveNode(mission(), state({ ...all, fields: { ...all.fields, budget: '1' } }))!.id, 'book');
});

test('conditions: known, unknown, equals, not_equals, direction; all must hold', () => {
  const m = specWith([
    node('a', { collects: ['x'], when: [{ op: 'unknown', field: 'y' }] }),
    node('b', { collects: ['x'], when: [{ op: 'equals', field: 'y', value: 'yes' }] }),
    node('c', { collects: ['x'], when: [{ op: 'not_equals', field: 'y', value: 'no' }, { op: 'direction', value: 'inbound' }] }),
  ]).missions[0]!;
  assert.equal(resolveNode(m, state())!.id, 'a');
  assert.equal(resolveNode(m, state({ fields: { y: 'yes' } }))!.id, 'b');
  assert.equal(resolveNode(m, state({ fields: { y: 'maybe' } })), null, 'c is inbound only');
  assert.equal(resolveNode(m, state({ fields: { y: 'maybe' }, direction: 'inbound' }))!.id, 'c');
  assert.equal(resolveNode(m, state({ fields: { y: 'no' }, direction: 'inbound' })), null);
});

test('resolveNode returns null when the flow is finished', () => {
  const s = state({ visited: new Set(['greet']), fields: { name: 'R', city: 'H', budget: '1', slot: 's' } });
  assert.equal(resolveNode(mission(), s), null);
});

test('resolveNode is pure: same state, same answer, state untouched', () => {
  const s = state({ visited: new Set(['greet']), fields: { name: 'R' }, asks: { city: 1 } });
  const before = JSON.stringify([s.fields, s.asks, [...s.visited]]);
  assert.equal(resolveNode(mission(), s)!.id, resolveNode(mission(), s)!.id);
  assert.equal(JSON.stringify([s.fields, s.asks, [...s.visited]]), before);
});

test('a field named like an Object property is not known by accident', () => {
  const m = specWith([node('q', { collects: ['constructor'] })]).missions[0]!;
  assert.equal(resolveNode(m, state())!.id, 'q');
});
