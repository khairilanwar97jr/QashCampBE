const tentAvailabilityRepo = require("../repositories/tentAvailabilityRepo");

const PREPARATION_DAYS = 1;
const CLEANUP_DAYS = 2;
const DAY_MS = 86_400_000;

function shiftDate(date, days) {
  return new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);
}

async function getTentAvailability(packageId, startDate, endDate) {
  const quantity = await tentAvailabilityRepo.getTentCapacity(packageId);
  if (quantity === null) return null;

  const reservations = await tentAvailabilityRepo.findTentReservations(
    packageId,
    shiftDate(startDate, -CLEANUP_DAYS),
    shiftDate(endDate, PREPARATION_DAYS),
  );

  const changes = new Map();
  for (const reservation of reservations) {
    const reservedFrom = shiftDate(reservation.start_date, -PREPARATION_DAYS);
    const firstDay = reservedFrom < startDate ? startDate : reservedFrom;
    const firstFreeDay = shiftDate(reservation.end_date, CLEANUP_DAYS + 1);
    changes.set(firstDay, (changes.get(firstDay) || 0) + reservation.quantity);
    changes.set(firstFreeDay, (changes.get(firstFreeDay) || 0) - reservation.quantity);
  }

  // Use peak demand so bookings on separate days do not consume stock twice.
  let booked = 0;
  let reservedQuantity = 0;
  for (const date of [...changes.keys()].sort()) {
    if (date > endDate) break;
    booked += changes.get(date);
    reservedQuantity = Math.max(reservedQuantity, booked);
  }

  const availableQuantity = Math.max(0, quantity - reservedQuantity);
  return {
    packageId,
    quantity,
    reservedQuantity,
    availableQuantity,
    available: availableQuantity > 0,
  };
}

module.exports = { getTentAvailability };
