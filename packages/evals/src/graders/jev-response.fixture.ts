export const jevResponseFixture = {
  result: {
    state: 'Completed',
    result: {
      model: 'jev-1.13.0',
      answers: {
        states_both_facts: { type: 'noul', noul: 0.8 },
      },
      usage: { input_tokens: 460, output_tokens: 24 },
    },
  },
  success: true,
  errors: [],
  messages: [],
} as const
