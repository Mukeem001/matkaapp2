export interface MarketResultState {
  openResult?: string | null;
  closeResult?: string | null;
  jodiResult?: string | null;
  isFinal?: boolean;
}

export type CompleteMarketResult = MarketResultState & {
  openResult: string;
  closeResult: string;
  jodiResult: string;
};

function isPanna(value: string | null | undefined): boolean {
  return Boolean(value && /^\d{2,3}$/.test(value.trim()));
}

export function hasCompleteMarketResult(
  result: MarketResultState | undefined,
): result is CompleteMarketResult {
  return Boolean(
    result &&
      isPanna(result.openResult) &&
      /^\d{2}$/.test(result.jodiResult?.trim() ?? "") &&
      isPanna(result.closeResult),
  );
}

export function shouldFetchLiveMarketResult(
  result: MarketResultState | undefined,
): boolean {
  return !result?.isFinal && !hasCompleteMarketResult(result);
}

export function shouldFetchFinalMarketResult(
  result: MarketResultState | undefined,
): boolean {
  return !result?.isFinal;
}

export function isPendingFinalResultError(
  fetchError: string | null | undefined,
): boolean {
  return Boolean(
    fetchError?.startsWith("DPBoss final result pending:") ||
      /^DPBoss final result for .+ is incomplete; preserving the saved result and retrying$/.test(
        fetchError ?? "",
      ),
  );
}

export function shouldRetryMarketResult(
  autoUpdate: boolean,
  fetchError: string | null | undefined,
): boolean {
  return autoUpdate || isPendingFinalResultError(fetchError);
}

export function chooseDpBossResult(
  finalResult: MarketResultState | undefined,
  liveResult: MarketResultState | undefined,
):
  | {
      result: MarketResultState;
      source: "final" | "live";
      finalResultPending: boolean;
    }
  | undefined {
  if (hasCompleteMarketResult(finalResult)) {
    return { result: finalResult, source: "final", finalResultPending: false };
  }
  if (hasCompleteMarketResult(liveResult)) {
    return {
      result: liveResult,
      source: "live",
      finalResultPending: Boolean(finalResult),
    };
  }
  if (finalResult) {
    return { result: finalResult, source: "final", finalResultPending: false };
  }
  if (liveResult) {
    return { result: liveResult, source: "live", finalResultPending: false };
  }
}

export function getFinalResultMismatchMessage(
  existing: MarketResultState | undefined,
  finalResult: MarketResultState,
): string | undefined {
  if (!hasCompleteMarketResult(existing) || !hasCompleteMarketResult(finalResult)) {
    return undefined;
  }

  const existingValues = [
    existing.openResult.trim(),
    existing.jodiResult.trim(),
    existing.closeResult.trim(),
  ];
  const finalValues = [
    finalResult.openResult.trim(),
    finalResult.jodiResult.trim(),
    finalResult.closeResult.trim(),
  ];
  if (existingValues.every((value, index) => value === finalValues[index])) {
    return undefined;
  }

  return `DPBoss final result ${finalValues[0]}-${finalValues[1]}-${finalValues[2]} differed from saved live result ${existingValues[0]}-${existingValues[1]}-${existingValues[2]}; authoritative final result applied`;
}

export function shouldMarkMarketResultFinal(
  marketIsClosed: boolean,
  fetchedResult: MarketResultState,
): boolean {
  return marketIsClosed && hasCompleteMarketResult(fetchedResult);
}
