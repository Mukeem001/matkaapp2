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
