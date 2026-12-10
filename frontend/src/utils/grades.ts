export const gradingPeriods = ['PRELIM', 'MIDTERM', 'PREFINAL', 'FINAL'] as const

const gradePeriodLabels: Record<string, string> = {
  PRELIM: 'Prelim', MIDTERM: 'Midterm', PREFINAL: 'Prefinal', FINAL: 'Final period', OVERALL: 'Overall',
}

export function gradePublicationPeriodLabel(period: string) {
  return gradePeriodLabels[period] ?? period
}
