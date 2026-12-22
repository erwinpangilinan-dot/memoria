import assert from 'node:assert/strict';
import { test } from 'node:test';
import { llmBaseUrl, llmModel, llmApiKey } from '../src/config.js';

test('llm helpers return Strata defaults when no env is set', () => {
  assert.equal(llmBaseUrl(), 'http://192.168.1.97:8081/v1');
  assert.equal(llmModel(), 'qwen4-35b-a3b-iq4');
  assert.equal(llmApiKey(), null);
});

test('llm helpers honor env overrides', () => {
  const saved = { ...process.env };
  try {
    process.env.MEMORIA_LLM_BASE_URL = 'http://example.test:1234/v1';
    process.env.MEMORIA_LLM_MODEL = 'test-model';
    process.env.MEMORIA_LLM_API_KEY = 'secret';
    assert.equal(llmBaseUrl(), 'http://example.test:1234/v1');
    assert.equal(llmModel(), 'test-model');
    assert.equal(llmApiKey(), 'secret');
  } finally {
    process.env.MEMORIA_LLM_BASE_URL = saved.MEMORIA_LLM_BASE_URL;
    process.env.MEMORIA_LLM_MODEL = saved.MEMORIA_LLM_MODEL;
    process.env.MEMORIA_LLM_API_KEY = saved.MEMORIA_LLM_API_KEY;
  }
});