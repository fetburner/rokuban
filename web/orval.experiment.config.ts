import { defineConfig } from 'orval'

export default defineConfig({
  zodTagsOperationsExperiment: {
    input: '../openapi.yaml',
    output: {
      target: './.orval-tags-operations-experiment/zod.ts',
      client: 'zod',
      mode: 'tags-operations',
    },
  },
})
