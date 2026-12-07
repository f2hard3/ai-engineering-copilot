
import "dotenv/config";
import { documents, testCases } from "./dataset.js";
import { splitIntoChunks } from "./retrieval.js";
import { splitIntoRecursiveChunks } from "./recursive-chunking.js";
import { evaluateRetrieval } from "./evaluation.js";
import { retrieveFromChroma } from "./chroma-retrieval.js";

const TOP_K = 3;
const MIN_SCORE = 0.4;

async function evaluateCollection(collectionName: string) {
  const evaluation = await evaluateRetrieval(
    testCases,
    (query, topK) =>
      retrieveFromChroma(query, topK, MIN_SCORE, collectionName),
    TOP_K,
  );

  console.log(`\n=== ${collectionName} ===`);

  for (const result of evaluation.results) {
    console.log({
      query: result.query,
      success: result.success,
      recallAtK: result.recallAtK.toFixed(4),
      precisionAtK: result.precisionAtK.toFixed(4),
      reciprocalRank: result.reciprocalRank.toFixed(4),
    });
  }

  console.log("\nSummary:", evaluation.summary);

  return evaluation.summary;
}

async function main(): Promise<void> {
  const basicChunks = splitIntoChunks(documents, 180, 30);
  const recursiveChunks = splitIntoRecursiveChunks(
    documents,
    180,
    30,
  );

  console.log("=== Dataset ===");
  console.log({
    documents: documents.length,
    testCases: testCases.length,
    basicChunks: basicChunks.length,
    recursiveChunks: recursiveChunks.length,
  });

  await evaluateCollection("fastify_issues_basic_eval");
  await evaluateCollection("fastify_issues_recursive_eval");
}

main().catch((error: unknown) => {
  console.error("Chroma evaluation failed:", error);
  process.exitCode = 1;
});
