'use strict';

const COIN_SCALE = 10000;

function coinsToUnits(coins) {
  const num = Number(coins);
  if (!Number.isFinite(num)) {
    throw new Error('Invalid coin amount');
  }
  return Math.round(num * COIN_SCALE);
}

function unitsToCoins(units) {
  return Number(units || 0) / COIN_SCALE;
}

function formatIndianNumber(num, maxDecimals = 4) {
  const n = Number(num);
  if (!Number.isFinite(n)) return '0';
  const rounded = Number(n.toFixed(maxDecimals));
  return rounded.toLocaleString('en-IN', {
    maximumFractionDigits: maxDecimals,
  });
}

function formatCoins(units) {
  const coins = unitsToCoins(units);
  return formatIndianNumber(coins, 4);
}

function unitsToPaise(units, coinsPerRupee) {
  const rate = Number(coinsPerRupee);
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  const coins = unitsToCoins(units);
  const rupees = coins / rate;
  return Math.floor(rupees * 100 + 1e-9);
}

function paiseToUnits(paise, coinsPerRupee) {
  const rate = Number(coinsPerRupee);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error('Invalid conversion rate');
  }
  const rupees = Number(paise) / 100;
  return Math.round(rupees * rate * COIN_SCALE);
}

function rupeesToUnits(rupees, coinsPerRupee) {
  return paiseToUnits(Math.round(Number(rupees) * 100), coinsPerRupee);
}

function paiseToRupees(paise) {
  return Number(paise || 0) / 100;
}

function formatInr(paise) {
  const rupees = paiseToRupees(paise);
  const isWhole = Math.abs(rupees - Math.round(rupees)) < 1e-9;
  return (
    '₹' +
    rupees.toLocaleString('en-IN', {
      minimumFractionDigits: isWhole ? 0 : 2,
      maximumFractionDigits: 2,
    })
  );
}

function calculateCommissionUnits(rewardUnits, commissionPercent) {
  const pct = Number(commissionPercent);
  if (!Number.isFinite(pct) || pct <= 0 || rewardUnits <= 0) return 0;
  // Exact integer arithmetic where commissionPercent has up to 2 decimals:
  // pct * 100 is an integer (basis points), divide by 10000
  const bps = Math.round(pct * 100);
  return Math.floor((rewardUnits * bps) / 10000);
}

module.exports = {
  COIN_SCALE,
  coinsToUnits,
  unitsToCoins,
  formatIndianNumber,
  formatCoins,
  unitsToPaise,
  paiseToUnits,
  rupeesToUnits,
  paiseToRupees,
  formatInr,
  calculateCommissionUnits,
};
