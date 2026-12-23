export const RATING_BANDS = [
  { label: "600–999", min: 600, max: 999 },
  { label: "1000–1399", min: 1000, max: 1399 },
  { label: "1400–1799", min: 1400, max: 1799 },
  { label: "1800+", min: 1800, max: 4000 },
];

export const MIN_COMPARISON_GAMES = 10;

export function ratingBand(elo) {
  return RATING_BANDS.find(band => elo >= band.min && elo <= band.max)?.label;
}
