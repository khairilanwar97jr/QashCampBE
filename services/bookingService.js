const bookingRepo = require("../repositories/bookingRepo");
const { getTentAvailability } = require("./tentAvailabilityService");
const { getAddOnAvailability } = require("./addOnService");
const { createBill, getBill } = require("../utils/billplz");
const PAYMENT_STATUS = require("../constants/paymentStatus");
const generateBookingRef = require("../utils/generateBookingRef");
const PACKAGE_NAMES = require("../constants/packageConstants");
const { toLatestBooking } = require("../dto/latestBooking");
const { sendPaymentReceipt } = require("../utils/email");

function getDepositPerUnit(packageName) {
  switch (packageName) {
    case PACKAGE_NAMES.RIMBAYU:
    case PACKAGE_NAMES.GELORA:
    case PACKAGE_NAMES.BELANTARA:
      return 100;
    case PACKAGE_NAMES.VOUCHER:
      return 0;
    default:
      return 50;
  }
}

async function checkTentQuantity({ packageId, startDate, endDate, quantity = 1 }) {
  const availability = await getTentAvailability(packageId, startDate, endDate);
  if (!availability) {
    if (quantity !== 1) throw new Error("A quantity greater than 1 is only supported for tent packages.");
    return;
  }

  if (quantity > availability.availableQuantity) {
    const error = new Error("Not enough tents for the selected dates. Available units: " + availability.availableQuantity + ".");
    error.code = "PT409";
    throw error;
  }
}

// --------------------
// CREATE BOOKING + PAYMENT
// --------------------
async function checkStandaloneStock({ startDate, endDate, quantity = 1 }, addonId) {
  const items = await getAddOnAvailability(startDate, endDate);
  const item = items.find(({ id }) => Number(id) === addonId);
  const availableQuantity = item?.available ? item.availableQuantity : 0;

  if (quantity > availableQuantity) {
    const error = new Error("Not enough stock for the selected dates. Available units: " + availableQuantity + ".");
    error.code = "PT409";
    throw error;
  }
}

async function createStandaloneBookingAndPayment(bookingData) {
  if (bookingData.type !== "WALK_IN") {
    throw new Error("Standalone rentals require type WALK_IN.");
  }

  return createBookingAndPayment(bookingData, { standalone: true });
}

async function createBookingAndPayment(bookingData, { standalone = false } = {}) {

  const bookingRef = generateBookingRef();

  const isWalkIn = bookingData.type === "WALK_IN";
  const quantity = bookingData.quantity ?? 1;
  const pkgData = await bookingRepo.getPackageById(bookingData.packageId);
  if (standalone && pkgData.add_on_item_id == null) {
    throw new Error("This package is not available as a standalone rental.");
  }

  const depositAmount = getDepositPerUnit(pkgData.name) * quantity;
  const FPX_FEE = 1.25;
  const packagePrice = Number(pkgData.price) * quantity;

  // ==================================================
  // 2️⃣ CALCULATE ADD-ONS
  // ==================================================
  const addOnTotal = Array.isArray(bookingData.addOns) && bookingData.addOns.length
    ? await bookingRepo.getAddonTotal(bookingData.addOns)
    : 0;

  // ==================================================
  // 3️⃣ CALCULATE NIGHTS
  // ==================================================
  const nightCount = calculateNights(
    bookingData.startDate,
    bookingData.endDate
  );

  const nightTotal = (nightCount - 1) * 50;

  // ==================================================
  // 4️⃣ EXPECTED TOTAL (BACKEND TRUTH)
  // ==================================================
  let expectedTotal;

  if (isWalkIn) {
    // WALK-IN = full calculation
    expectedTotal =
      packagePrice +
      addOnTotal +
      nightTotal +
      depositAmount;
  } else {
    // BOOKING = deposit only
    expectedTotal = depositAmount;
  }

  console.log("===== PRICE CALCULATION =====");
  console.log("Frontend Total:", bookingData.total);
  console.log("Package:", packagePrice);
  console.log("AddOns:", addOnTotal);
  console.log("Nights:", nightTotal);
  console.log("Deposit:", depositAmount);
  console.log("Expected Total:", expectedTotal);

  // ==================================================
  // 5️⃣ VALIDATION (BEFORE DB SAVE)
  // ==================================================
  if (Number(bookingData.total) !== Number(expectedTotal)) {
    console.log("❌ TOTAL MISMATCH");
    throw new Error(
      `Total mismatch. FE: ${bookingData.total}, BE: ${expectedTotal}`
    );
  }

  console.log("✅ TOTAL VALIDATED");

// ==================================================
// 6️⃣ SAVE BOOKING (ONLY AFTER VALIDATION)
// ==================================================
if (standalone) {
  await checkStandaloneStock(bookingData, Number(pkgData.add_on_item_id));
} else {
  await checkTentQuantity(bookingData);
}

const booking = await bookingRepo.createBookingWithAddons(
  bookingData,
  bookingRef
);

// If the frontend passed a canvas image string, save it into 'booking_attch'
if (bookingData.summarySnapshot) {
  try {
    // 1. Save attachment and capture the returned row object 
    const savedAttachment = await bookingRepo.saveBookingAttachment(
      bookingRef, 
      bookingData.summarySnapshot
    );
    
    // 2. ✅ LINK IT BACK SAFELY USING THE REPO METHOD (Fixes the "supabase is not defined" error!)
    if (savedAttachment && savedAttachment.id) {
      await bookingRepo.updateBookingAttachmentId(booking.id, savedAttachment.id);
        
      console.log(`✅ LINKED ATTACHMENT ID ${savedAttachment.id} TO BOOKING ID ${booking.id}`);
    }
    
    console.log("✅ SNAPSHOT ATTACHMENT SAVED SUCCESSFULLY");
  } catch (attachErr) {
    console.error("⚠️ Failed to save snapshot attachment:", attachErr.message);
  }
}

  // ==================================================
  // 7️⃣ INIT FINANCIAL STATE
  // ==================================================
  await bookingRepo.updateFinancialInit(booking.id, {
    deposit_amount: depositAmount,
    total_paid: 0,
    refund_amount: 0,
    net_amount: 0,
    payment_status: "UNPAID"
  });

  // ==================================================
  // 8️⃣ DETERMINE BILL AMOUNT
  // ==================================================
  const billAmount = expectedTotal + FPX_FEE;

  // ==================================================
  // 9️⃣ CREATE BILLPLZ PAYMENT
  // ==================================================
  const billUrl = await createBill({
    name: `${booking.first_name} ${booking.last_name}`,
    email: booking.email_addr,
    amount: Math.round(billAmount * 100),
    bookingId: booking.id,
    bookingRef: booking.booking_ref,
    paymentType: isWalkIn ? "FULL" : "DEPOSIT"
  });

  const billplzId = billUrl.split("/").pop();

  await bookingRepo.updateBillplzId(booking.id, billplzId);

  // ==================================================
  // 🔟 RETURN RESPONSE
  // ==================================================
  return {
    booking,
    paymentUrl: billUrl
  };
}



// --------------------
// HANDLE BILLPLZ CALLBACK
// --------------------
const pendingPaymentChecks = new Map();

async function handleBillplzCallback({ billplzId }) {
  if (!billplzId) throw new Error("Bill ID is required");
  if (pendingPaymentChecks.has(billplzId)) {
    return pendingPaymentChecks.get(billplzId);
  }
  const check = (async () => {
    // Read payment and references from Billplz, never trust browser/callback claims.
    const bill = await getBill(billplzId);
    if (String(bill.id) !== String(billplzId)) throw new Error("Bill ID mismatch");
    return applyVerifiedPayment({
      billplzId: bill.id,
      bookingId: bill.reference_1,
      paymentType: bill.reference_2,
      paid: bill.paid,
      amount: bill.paid_amount,
    });
  })();
  pendingPaymentChecks.set(billplzId, check);
  try {
    return await check;
  } finally {
    pendingPaymentChecks.delete(billplzId);
  }
}

async function applyVerifiedPayment({
  billplzId,
  bookingId,
  paymentType,
  paid,
  amount,
}) {
  const paidAmount = Number(amount || 0) / 100;
  const isPaid = paid === true || paid === "true";
  const FPX_FEE = 1.25;
  let booking;

  if (bookingId) {
    booking = await bookingRepo.getBookingById(bookingId);
  } else {
    booking = await bookingRepo.getBookingByBillplzId(billplzId);
  }

  if (!booking) throw new Error("Booking not found");

  if (String(booking.billplz_id) !== String(billplzId)) {
    console.log("Ignoring stale Billplz callback:", billplzId);
    return;
  }

  if (!isPaid) return;

  let normalizedPaymentType = String(paymentType || "").toUpperCase();
  // Older initial bills used a package ID instead of a payment type.
  if (!["DEPOSIT", "FINAL", "FULL"].includes(normalizedPaymentType) &&
      booking.payment_status === PAYMENT_STATUS.UNPAID) {
    normalizedPaymentType = booking.booking_type === "WALK_IN" ? "FULL" : "DEPOSIT";
  }
  const validTransition =
    (normalizedPaymentType === "DEPOSIT" &&
      booking.booking_type === "BOOKING" &&
      booking.payment_status === PAYMENT_STATUS.UNPAID) ||
    (normalizedPaymentType === "FINAL" &&
      booking.booking_type === "BOOKING" &&
      booking.payment_status === PAYMENT_STATUS.DEPOSIT_PAID) ||
    (normalizedPaymentType === "FULL" &&
      booking.booking_type === "WALK_IN" &&
      booking.payment_status === PAYMENT_STATUS.UNPAID);

  if (!validTransition) {
    console.log("Ignoring duplicate or invalid payment callback:", {
      bookingId: booking.id,
      paymentType: normalizedPaymentType,
      paymentStatus: booking.payment_status,
    });
    return;
  }

  let paymentStatus = PAYMENT_STATUS.FAILED;
  let newTotalPaid = booking.total_paid || 0;

  let deposit = booking.deposit_amount;
  if (deposit == null) {
    const [pkg, quantity] = await Promise.all([
      bookingRepo.getPackageById(booking.package_id),
      bookingRepo.getTentReservationQuantity(booking.id, booking.package_id),
    ]);
    deposit = getDepositPerUnit(pkg.name) * quantity;
  }
  deposit = Number(deposit);

  if (normalizedPaymentType === "DEPOSIT") {
    paymentStatus = PAYMENT_STATUS.DEPOSIT_PAID;
    newTotalPaid = deposit;
  }
  else if (normalizedPaymentType === "FINAL") {
    paymentStatus = PAYMENT_STATUS.PAID;
    const cleanPaidAmount = paidAmount - FPX_FEE;
    newTotalPaid = Number(booking.total_paid || 0) + cleanPaidAmount;
  }
  else if (normalizedPaymentType === "FULL") {
    paymentStatus = PAYMENT_STATUS.PAID;
    newTotalPaid = booking.total || 0;
  }

  const netAmount = newTotalPaid - deposit;

const bookingStatus =
  paymentStatus === PAYMENT_STATUS.PAID ||
  paymentStatus === PAYMENT_STATUS.DEPOSIT_PAID
    ? "BOOKED"
    : null;

await bookingRepo.updatePaymentAndFinance(
  booking.id,
  paymentStatus,
  newTotalPaid,
  netAmount,
  bookingStatus
);

  console.log("✅ PAYMENT UPDATED:", {
    bookingId: booking.id,
    paymentStatus,
    newTotalPaid,
    netAmount,
  });

  try {
    const packageData = await bookingRepo.getPackageById(booking.package_id);
    const paymentDate = new Intl.DateTimeFormat("en-MY", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "Asia/Kuala_Lumpur",
    }).format(new Date());

    await sendPaymentReceipt({
      to_email: booking.email_addr,
      customer_name: `${booking.first_name} ${booking.last_name || ""}`.trim(),
      booking_ref: booking.booking_ref,
      package_name: packageData?.name || "QashCamp Package",
      start_date: booking.start_date,
      end_date: booking.end_date,
      payment_date: paymentDate,
      payment_status: paymentStatus,
      amount_paid: paidAmount.toFixed(2),
      payment_message:
        normalizedPaymentType === "DEPOSIT"
          ? "Your deposit has been received and your booking is secured."
          : "Your booking has been paid in full.",
      year: new Date().getFullYear(),
    });

    console.log("✅ PAYMENT RECEIPT SENT:", booking.booking_ref);
  } catch (emailError) {
    console.error("❌ Payment was recorded, but receipt email failed:", emailError.message);
  }
}

//redirect method
async function getBookingStatus(id) {
  const booking = await bookingRepo.getBookingById(id);
  if (booking?.billplz_id && [PAYMENT_STATUS.UNPAID, PAYMENT_STATUS.DEPOSIT_PAID].includes(booking.payment_status)) {
    await handleBillplzCallback({ billplzId: booking.billplz_id });
    return bookingRepo.getBookingById(id);
  }
  return booking;
}

async function getLatestBookings() {
  const bookings = await bookingRepo.getLatestBookings();
  return bookings.map(toLatestBooking);
}

async function getLatestBookingDetailsById(id) {
  return bookingRepo.getLatestBookingDetailsById(id);
}

async function getBookingSnapshot(bookingRef) {
  if (!bookingRef) throw new Error("Booking reference string is required");
  return bookingRepo.getAttachmentByRef(bookingRef);
}

async function searchBooking({ bookingRef, phoneNo, emailAddr }) {

  return bookingRepo.searchBooking({
    bookingRef,
    phoneNo,
    emailAddr,
  });
}

// ==================================================
// FINAL PAYMENT (FOR BOOKING ONLY)
// ==================================================
async function createFinalPayment({
  bookingId,
  addOns = [],
  extraNightCount = 0,
  summarySnapshot // ◄ Added to capture frontend base64 payload
}) {

  const FPX_FEE = 1.25;
  const NIGHT_RATE = 50;

  const booking = await bookingRepo.getBookingById(bookingId);
  if (!booking) throw new Error("Booking not found");

  if (booking.payment_status === "PAID") {
    throw new Error("Already fully paid");
  }

  // ==================================================
  // 📸 SAVE THE FINAL PAYMENT SNAPSHOT
  // ==================================================
  if (summarySnapshot) {
    // Updates only the new column on the existing unique row
    await bookingRepo.updateFinalPaymentSnapshot(booking.booking_ref, summarySnapshot);
  }

  // ==================================================
  // 1️⃣ GET BASE DATA
  // ==================================================
  const quantity = await bookingRepo.getTentReservationQuantity(booking.id, booking.package_id);
  const unitPrice = booking.package_price ?? (await bookingRepo.getPackageById(booking.package_id)).price;
  const packagePrice = Number(unitPrice) * quantity;

  const addOnTotal = addOns?.length
    ? await bookingRepo.getAddonTotal(addOns)
    : 0;

  // Keep the reservation table aligned with the add-ons submitted for the
  // final payment. Existing add-ons are updated to avoid duplicate rows.
  if (addOns?.length) {
    await bookingRepo.syncFinalPaymentAddons(booking, addOns);
  }

  const nightTotal = extraNightCount * NIGHT_RATE;

  const depositAmount = Number(booking.deposit_amount ?? 0);

  // ==================================================
  // 2️⃣ FULL BUSINESS TOTAL (NO FPX)
  // ==================================================
  const fullTotal =
    packagePrice +
    addOnTotal +
    nightTotal +
    depositAmount;

  // ==================================================
  // 3️⃣ REMAINING BUSINESS AMOUNT
  // ==================================================
  const remaining =
    fullTotal - (booking.total_paid || 0);

  // ==================================================
  // 4️⃣ BILLPLZ AMOUNT (INCLUDES FPX)
  // ==================================================
  const billAmount = remaining + FPX_FEE;

  // ==================================================
  // 5️⃣ CREATE BILL
  // ==================================================
  const billUrl = await createBill({
    name: booking.first_name,
    email: booking.email_addr,
    amount: Math.round(billAmount * 100),
    bookingId: booking.id,
    bookingRef: booking.booking_ref,
    paymentType: "FINAL"
  });

  const billplzId = billUrl.split("/").pop();

  await bookingRepo.updateBillplzId(booking.id, billplzId);

  return {
    paymentUrl: billUrl,
    amount: billAmount,
    bookingId: booking.id
  };
}



//get booking ref method 
async function getBookingByRef(bookingRef) {
  const booking = await bookingRepo.getBookingByRef(bookingRef);
  if (!booking) return booking;

  const quantity = await bookingRepo.getTentReservationQuantity(booking.id, booking.package_id);
  return { ...booking, quantity };
}

//clacualate total amount for add on and extra night  
function calculateNights(startDate, endDate) {
  const start = new Date(startDate);
  const end = new Date(endDate);

  const diffTime = end - start;
  return Math.max(1, diffTime / (1000 * 60 * 60 * 24));
}

// =================================================================
// GET BLOCKED LOGISTICS TIMELINES
// =================================================================
async function getBlockedLogisticsTimelines(year, month) {
  const { records, totalCount } = await bookingRepo.getBlockedBookingDates(year, month);

  const formattedRecords = records.map((row) => ({
    id: Number(row.id),
    packageId: Number(row.package_id),
    startDate: row.start_date,
    endDate: row.end_date,
    firstName: row.first_name
  }));

  return {
    total: totalCount,
    bookings: formattedRecords
  };
}


async function createBookingAndPaymentLiveTest(bookingData) {

  const bookingRef = generateBookingRef();

  const isWalkIn = bookingData.type === "WALK_IN";

  // ❌ REMOVE DEPOSIT IN TEST MODE
  let depositAmount = 0;

  // ==================================================
  // 1️⃣ GET PACKAGE PRICE
  // ==================================================
  const pkgData = await bookingRepo.getPackageById(bookingData.packageId);

  if (!pkgData) {
    throw new Error("Package not found");
  }

  const packagePrice = Number(pkgData.price) * (bookingData.quantity ?? 1);

  // ==================================================
  // 2️⃣ ADD-ONS (same)
  // ==================================================
  const addOnTotal = Array.isArray(bookingData.addOns) && bookingData.addOns.length
    ? await bookingRepo.getAddonTotal(bookingData.addOns)
    : 0;

  // ==================================================
  // 3️⃣ NIGHTS (same)
  // ==================================================
  const nightCount = calculateNights(
    bookingData.startDate,
    bookingData.endDate
  );

  const nightTotal = (nightCount - 1) * 50;

  // ==================================================
  // 4️⃣ EXPECTED TOTAL (TEST MODE)
  // ==================================================
  let expectedTotal =
    packagePrice +
    addOnTotal +
    nightTotal +
    depositAmount;

  if (Number(bookingData.total) !== Number(expectedTotal)) {
    throw new Error(`Total mismatch (TEST). FE: ${bookingData.total}, BE: ${expectedTotal}`);
  }

  // ==================================================
  // 5️⃣ SAVE BOOKING (same)
  // ==================================================
  await checkTentQuantity(bookingData);

  const booking = await bookingRepo.createBookingWithAddons(
    bookingData,
    bookingRef
  );

  // snapshot (same)
  if (bookingData.summarySnapshot) {
    try {
      const savedAttachment = await bookingRepo.saveBookingAttachment(
        bookingRef,
        bookingData.summarySnapshot
      );

      if (savedAttachment && savedAttachment.id) {
        await bookingRepo.updateBookingAttachmentId(booking.id, savedAttachment.id);
      }
    } catch (e) {}
  }

  // ==================================================
  // 6️⃣ FINANCIAL INIT (same but deposit = 0)
  // ==================================================
  await bookingRepo.updateFinancialInit(booking.id, {
    deposit_amount: 0,
    total_paid: 0,
    refund_amount: 0,
    net_amount: 0,
    payment_status: "UNPAID"
  });

  // ==================================================
  // 7️⃣ BILLPLZ (THIS IS CRITICAL 🔥 SAME LOGIC)
  // ==================================================
  const billAmount =
    packagePrice +
    addOnTotal +
    nightTotal +
    depositAmount + 1.25;

  const billUrl = await createBill({
    name: `${booking.first_name} ${booking.last_name}`,
    email: booking.email_addr,
    amount: billAmount * 100,
    bookingId: booking.id,
    bookingRef: booking.booking_ref,
    paymentType: isWalkIn ? "FULL" : "DEPOSIT"
  });

  const billplzId = billUrl.split("/").pop();

  await bookingRepo.updateBillplzId(booking.id, billplzId);

  // ==================================================
  // 8️⃣ RETURN (IMPORTANT)
  // ==================================================
  return {
    booking,
    paymentUrl: billUrl
  };
}

module.exports = {
  createBookingAndPayment,
  createStandaloneBookingAndPayment,
  handleBillplzCallback,
  getBookingStatus,
  getLatestBookings,
  getLatestBookingDetailsById,
  searchBooking,
  createFinalPayment,
  getBookingByRef,
  getBookingSnapshot,
  getBlockedLogisticsTimelines,
  createBookingAndPaymentLiveTest,
};
