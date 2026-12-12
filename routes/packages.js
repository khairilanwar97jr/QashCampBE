const express = require("express");
const router = express.Router();

const packageService = require("../services/packageService");
const { z } = require("zod");
const { getTentAvailability } = require("../services/tentAvailabilityService");

const tentAvailabilityQuery = z.object({
  startDate: z.iso.date(),
  endDate: z.iso.date(),
}).refine(({ startDate, endDate }) => startDate <= endDate);

router.get("/:id/tent-availability", async (req, res) => {
  const packageId = Number(req.params.id);
  const dates = tentAvailabilityQuery.safeParse(req.query);

  if (!/^\d+$/.test(req.params.id) || !Number.isSafeInteger(packageId) || packageId < 1 || !dates.success) {
    return res.status(400).json({ message: "A valid package ID, startDate, and endDate are required (YYYY-MM-DD)." });
  }

  try {
    const availability = await getTentAvailability(packageId, dates.data.startDate, dates.data.endDate);
    if (!availability) {
      return res.status(404).json({ message: "Tent package not found." });
    }
    res.json(availability);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Server error" });
  }
});

router.get("/availability", async (req, res) => {
  const { startDate, endDate } = req.query;

  if (!startDate || !endDate) {
    return res.status(400).json({
      message: "Missing startDate or endDate"
    });
  }

  try {
    const availability =
      await packageService.getAllPackagesAvailability(startDate, endDate);

    res.json(availability);

  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Server error" });
  }
});

// Get blocked calendar dates for one package
router.get("/:id/blocked-dates", async (req, res) => {
  const { id } = req.params;
  const { startDate, endDate } = req.query;

  if (!startDate || !endDate) {
    return res.status(400).json({
      message: "Missing startDate or endDate"
    });
  }

  try {
    const blockedDates = await packageService.getPackageBlockedDates(
      id,
      startDate,
      endDate
    );

    res.json(blockedDates);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Server error" });
  }
});


//get package by id
router.get("/:id", async (req, res) => {

  try {
    const { id } = req.params;

    const result =
      await packageService.getPackageById(id);

    res.status(200).json(result);

  } catch (err) {
    console.error(err);

    res.status(500).json({
      message: err.message
    });
  }
});

module.exports = router;
