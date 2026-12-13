// Lint do agente (npm run lint). Só as regras recomendadas: aponta erros prováveis, não estilo.
import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['data/', 'node_modules/'] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: globals.node },
    rules: {
      // `catch {}` vazio é usado de propósito (ex.: arquivo ausente vira valor padrão).
      'no-empty': ['error', { allowEmptyCatch: true }],
      // Variáveis com _ na frente ficam de fora de propósito (ex.: desestruturação para remover um campo).
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
    },
  },
];
