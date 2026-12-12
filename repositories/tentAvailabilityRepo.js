const supabase = require("../config/supabase");
const PAYMENT_STATUS = require("../constants/paymentStatus");

async function getTentCapacity(packageId) {
  const { count, error } = await supabase
    .from("tent")
    .select("id", { count: "exact", head: true })
    .eq("package_id", packageId);

  if (error) throw error;
  if (count === 0) return null;

  const { count: available, error: availabilityError } = await supabase
    .from("tent")
    .select("id", { count: "exact", head: true })
    .eq("package_id", packageId)
    .eq("status", "AVAILABLE");

  if (availabilityError) throw availabilityError;
  return available;
}

async function findTentReservations(packageId, earliestEndDate, latestStartDate) {
  const pageSize = 500;
  const reservations = [];

  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabase
      .from("booking_tent_reservation")
      .select("quantity, start_date, end_date, user_booking!inner(booking_status)")
      .eq("package_id", packageId)
      .eq("status", 1)
      .eq("user_booking.status", 1)
      .eq("user_booking.booking_status", "BOOKED")
      .in("user_booking.payment_status", [PAYMENT_STATUS.PAID, PAYMENT_STATUS.DEPOSIT_PAID])
      .lte("start_date", latestStartDate)
      .gte("end_date", earliestEndDate)
      .order("id")
      .range(offset, offset + pageSize - 1);

    if (error) throw error;
    reservations.push(...data);
    if (data.length < pageSize) return reservations;
  }
}

module.exports = { getTentCapacity, findTentReservations };
