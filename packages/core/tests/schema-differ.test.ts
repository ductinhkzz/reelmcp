import { describe, expect, it } from 'vitest';
import type { CapabilitiesSnapshot, McpToolDefinition } from '@ghost-alpha/mcp-replay-contracts';
import { diffCapabilities, formatDiffMarkdown } from '../src/index.js';

function makeCyclicTool(index: number, mutate: boolean): McpToolDefinition {
  return {
    name: `tool_${index}`,
    inputSchema: {
      type: 'object',
      required: mutate ? ['q', 'tenant'] : ['q'],
      properties: {
        q: { type: 'string', minLength: mutate ? 4 : 1 },
        tenant: { type: 'string' },
        node: { $ref: '#/$defs/Node' },
      },
      $defs: {
        Node: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            children: { type: 'array', items: { $ref: '#/$defs/Node' } },
          },
        },
      },
    },
  };
}

describe('schema-differ', () => {
  it('applies contravariant input rules and covariant output rules accurately', () => {
    const base: CapabilitiesSnapshot = {
      tools: [
        {
          name: 'search',
          description: 'v1',
          annotations: { readOnlyHint: true, destructiveHint: false },
          inputSchema: {
            type: 'object',
            required: ['q'],
            properties: {
              q: { type: 'string', minLength: 1 },
              limit: { type: 'number', maximum: 100 },
              mode: { type: 'string', enum: ['fast', 'full'] },
            },
          },
          outputSchema: {
            type: 'object',
            properties: {
              count: { type: 'integer' },
              status: { type: 'string', enum: ['ok'] },
            },
          },
        },
        {
          name: 'removed_tool',
          inputSchema: { type: 'object' },
        },
      ],
      resources: [{ uri: 'file:///a.txt', name: 'a', mimeType: 'text/plain' }],
      prompts: [
        {
          name: 'summarize',
          arguments: [{ name: 'doc', required: false }],
        },
      ],
    };

    const candidate: CapabilitiesSnapshot = {
      tools: [
        {
          name: 'search',
          description: 'v2',
          annotations: { readOnlyHint: false, destructiveHint: true },
          inputSchema: {
            type: 'object',
            required: ['q', 'tenant'], // breaking (input narrowed)
            properties: {
              q: { type: 'string', minLength: 3 }, // breaking (input narrowed)
              tenant: { type: 'string' },
              limit: { type: 'integer', maximum: 50 }, // breaking x2 (narrowed number->integer & max 100->50)
              mode: { type: 'string', enum: ['fast', 'full', 'deep'] }, // non-breaking (input widened)
            },
          },
          outputSchema: {
            type: 'object',
            properties: {
              count: { type: 'number' }, // breaking (output widened integer->number)
              status: { type: 'string', enum: ['ok', 'partial'] }, // breaking (output widened enum)
            },
          },
        },
        {
          name: 'added_tool',
          inputSchema: { type: 'object' },
        },
      ],
      resources: [
        { uri: 'file:///a.txt', name: 'a', mimeType: 'application/json' },
        { uri: 'file:///b.txt', name: 'b', mimeType: 'text/plain' },
      ],
      prompts: [
        {
          name: 'summarize',
          arguments: [
            { name: 'doc', required: true },
            { name: 'style', required: false },
          ],
        },
      ],
    };

    const report = diffCapabilities(base, candidate);
    expect(report.hasBreaking).toBe(true);

    const codes = new Set(report.changes.map((c) => `${c.severity}:${c.code}`));
    expect(codes.has('breaking:TOOL_REMOVED')).toBe(true);
    expect(codes.has('non-breaking:TOOL_ADDED')).toBe(true);
    expect(codes.has('breaking:TOOL_ANNOTATION_REGRESSION')).toBe(true);
    expect(codes.has('breaking:SCHEMA_REQUIRED_ADDED')).toBe(true);
    expect(codes.has('breaking:SCHEMA_BOUND_TIGHTENED')).toBe(true);
    expect(codes.has('non-breaking:SCHEMA_ENUM_ADDED')).toBe(true);
    expect(codes.has('breaking:SCHEMA_TYPE_NARROWED')).toBe(true);
    expect(codes.has('breaking:SCHEMA_TYPE_WIDENED')).toBe(true);
    expect(codes.has('breaking:SCHEMA_ENUM_ADDED')).toBe(true);
    expect(codes.has('breaking:RESOURCE_MIME_CHANGED')).toBe(true);
    expect(codes.has('non-breaking:RESOURCE_ADDED')).toBe(true);
    expect(codes.has('breaking:PROMPT_ARG_REQUIRED_ADDED')).toBe(true);
    expect(codes.has('non-breaking:PROMPT_OPTIONAL_ARG_ADDED')).toBe(true);

    const markdown = formatDiffMarkdown(report);
    expect(markdown).toContain('BREAKING');
    expect(markdown).toContain('| Severity | Surface | Item | Path | Change |');
  });

  it('diffs 1,000 cyclic $ref MCP tools iteratively in < 100 ms', () => {
    const count = 1_000;
    const base: CapabilitiesSnapshot = {
      tools: Array.from({ length: count }, (_, i) => makeCyclicTool(i, false)),
      resources: [],
      prompts: [],
    };
    const cand: CapabilitiesSnapshot = {
      tools: Array.from({ length: count }, (_, i) => makeCyclicTool(i, i % 20 === 0)),
      resources: [],
      prompts: [],
    };

    const start = performance.now();
    const report = diffCapabilities(base, cand);
    const elapsedMs = performance.now() - start;

    expect(report.hasBreaking).toBe(true);
    expect(report.breakingCount).toBe(100); // 50 mutated tools * (required added + minLength tightened)
    expect(elapsedMs).toBeLessThan(100);
  });
});
