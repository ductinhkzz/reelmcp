const LOCAL_PLANNING_JARGON_RE =
  /\b(?:wave|phase|step|batch|sprint|milestone|part|task)\s*#?\d+\b/i;

export default {
  extends: ['@commitlint/config-conventional'],
  plugins: [
    {
      rules: {
        'no-local-planning-jargon': ({ header = '', body = '', footer = '' }) => {
          const text = [header, body, footer].filter(Boolean).join('\n');
          const match = text.match(LOCAL_PLANNING_JARGON_RE);
          return [
            !match,
            `avoid local planning label "${match?.[0] ?? ''}" in commit messages; describe the concrete change instead`,
          ];
        },
      },
    },
  ],
  rules: {
    'no-local-planning-jargon': [2, 'always'],
  },
};
