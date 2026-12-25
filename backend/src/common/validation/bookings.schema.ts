import { z } from 'zod';
import { PassengerType, SSRType } from '../types';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const INDIAN_PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const INDIAN_GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

/**
 * Strictly validates that a YYYY-MM-DD string represents an actual calendar date (leap-year safe).
 */
export function isValidCalendarDate(dateStr: string): boolean {
  if (!ISO_DATE_RE.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Computes exact completed calendar age in years on referenceDateStr (both YYYY-MM-DD, UTC).
 * Returns negative value if dobStr is after referenceDateStr; returns null if either date is invalid.
 */
export function calculateAgeOnDate(dobStr: string, referenceDateStr: string): number | null {
  if (!isValidCalendarDate(dobStr) || !isValidCalendarDate(referenceDateStr)) {
    return null;
  }
  const [dobY, dobM, dobD] = dobStr.split('-').map(Number);
  const [refY, refM, refD] = referenceDateStr.split('-').map(Number);
  if (dobY > refY || (dobY === refY && (dobM > refM || (dobM === refM && dobD > refD)))) {
    return -1;
  }
  let age = refY - dobY;
  if (refM < dobM || (refM === dobM && refD < dobD)) {
    age -= 1;
  }
  return age;
}

/**
 * Validates passenger DOB against a specific travel date (YYYY-MM-DD, UTC) per TBO/IATA age thresholds:
 * - Adult: >= 12 years
 * - Child: >= 2 and < 12 years
 * - Infant: >= 0 and < 2 years
 */
export function validatePassengerAgeForTravelDate(
  type: PassengerType,
  dobStr: string,
  travelDateStr: string,
): { valid: boolean; reason?: string } {
  if (!isValidCalendarDate(dobStr)) {
    return { valid: false, reason: `Invalid calendar date of birth: ${dobStr}` };
  }
  const todayUtc = new Date().toISOString().slice(0, 10);
  const ageToday = calculateAgeOnDate(dobStr, todayUtc);
  if (ageToday === null || ageToday < 0) {
    return { valid: false, reason: 'Date of birth cannot be in the future.' };
  }
  const ageOnTravel = calculateAgeOnDate(dobStr, travelDateStr);
  if (ageOnTravel === null || ageOnTravel < 0) {
    return { valid: false, reason: `Date of birth cannot be after travel date (${travelDateStr}).` };
  }
  if (type === PassengerType.INFANT && ageOnTravel >= 2) {
    return {
      valid: false,
      reason: `Infant must be under 2 years old on travel date ${travelDateStr} (age: ${ageOnTravel}).`,
    };
  }
  if (type === PassengerType.CHILD && (ageOnTravel < 2 || ageOnTravel >= 12)) {
    return {
      valid: false,
      reason: `Child must be between 2 and 11 years old on travel date ${travelDateStr} (age: ${ageOnTravel}).`,
    };
  }
  if (type === PassengerType.ADULT && ageOnTravel < 12) {
    return {
      valid: false,
      reason: `Adult must be at least 12 years old on travel date ${travelDateStr} (age: ${ageOnTravel}).`,
    };
  }
  return { valid: true };
}

export const BookingGstDetailsSchema = z.object({
  gstNumber: z
    .string()
    .trim()
    .toUpperCase()
    .regex(INDIAN_GSTIN_RE, 'GSTIN must be a valid 15-character Indian GST number'),
  companyName: z.string().trim().min(2, 'GST company name is required').max(150),
  companyAddress: z.string().trim().max(255).optional().or(z.literal('')),
  companyContactNumber: z
    .string()
    .trim()
    .regex(/^\d{8,15}$/, 'GST contact number must be 8 to 15 digits')
    .optional()
    .or(z.literal('')),
  companyEmail: z.string().trim().email('Invalid GST company email').optional().or(z.literal('')),
});

export const PassengerSchema = z
  .object({
    type: z.nativeEnum(PassengerType),
    title: z.enum(['MR', 'MS', 'MRS', 'MSTR', 'MISS'], {
      errorMap: () => ({ message: 'Please select a valid title (MR, MS, MRS, MSTR, MISS)' }),
    }),
    firstName: z
      .string()
      .min(2, 'First name must be at least 2 characters')
      .max(50, 'First name must not exceed 50 characters')
      .trim()
      .regex(/^[a-zA-Z\s]+$/, 'First name should only contain alphabetic characters'),
    lastName: z
      .string()
      .min(2, 'Last name must be at least 2 characters')
      .max(50, 'Last name must not exceed 50 characters')
      .trim()
      .regex(/^[a-zA-Z\s]+$/, 'Last name should only contain alphabetic characters'),
    gender: z.enum(['MALE', 'FEMALE', 'OTHER']),
    dateOfBirth: z
      .string()
      .regex(ISO_DATE_RE, 'Date of birth must be in YYYY-MM-DD format')
      .refine((d) => isValidCalendarDate(d), 'Date of birth is not a valid calendar date'),
    associatedAdultIndex: z.number().int().min(0).optional(),
    isLead: z.boolean().default(false),
    pan: z
      .string()
      .trim()
      .toUpperCase()
      .regex(INDIAN_PAN_RE, 'PAN must be a valid 10-character Indian PAN (e.g. ABCDE1234F)')
      .optional()
      .or(z.literal('')),
    passportNumber: z.string().min(5).max(20).optional().or(z.literal('')),
    passportExpiry: z
      .string()
      .regex(ISO_DATE_RE)
      .refine((d) => isValidCalendarDate(d), 'Invalid passport expiry date')
      .optional()
      .or(z.literal('')),
    passportIssueCountry: z.string().min(2).max(3).toUpperCase().optional().or(z.literal('')),
  })
  .refine(
    (pax) => {
      // Reject future DOB unconditionally; exact travel-date validation runs when travel dates are provided
      const todayUtc = new Date().toISOString().slice(0, 10);
      const ageToday = calculateAgeOnDate(pax.dateOfBirth, todayUtc);
      return ageToday !== null && ageToday >= 0;
    },
    {
      message: 'Date of birth cannot be in the future',
      path: ['dateOfBirth'],
    },
  )
  .refine(
    (pax) => {
      // Infant must have valid title MSTR or MISS
      if (pax.type === PassengerType.INFANT) {
        return pax.title === 'MSTR' || pax.title === 'MISS';
      }
      return true;
    },
    {
      message: 'Infant title must be MSTR for male or MISS for female according to airline regulations',
      path: ['title'],
    },
  );

export const BookingContactSchema = z.object({
  email: z
    .string()
    .min(5, 'Email is required')
    .email('Please enter a valid email address')
    .trim(),
  countryCode: z
    .string()
    .min(1, 'Country code required')
    .max(6)
    .regex(/^\+?\d+$/, 'Invalid country code format')
    .default('+91'),
  phone: z
    .string()
    .min(8, 'Phone number must be at least 8 digits')
    .max(15, 'Phone number must not exceed 15 digits')
    .regex(/^\d+$/, 'Phone number must only contain digits')
    .trim(),
});

export const SSRSelectionSchema = z.object({
  passengerIndex: z.number().int().min(0),
  segmentIndex: z.number().int().min(0).default(0),
  tripIndicator: z.number().int().min(1).max(2).default(1),
  type: z.nativeEnum(SSRType),
  code: z.string().min(1),
  description: z.string().min(1),
  price: z.number().nonnegative(),
  currency: z.string().length(3).default('INR').optional(),
  origin: z.string().length(3).optional(),
  destination: z.string().length(3).optional(),
  weight: z.number().nonnegative().optional(),
  wayType: z.number().int().optional(),
  airlineCode: z.string().max(5).optional(),
  flightNumber: z.string().max(20).optional(),
  rowNo: z.string().max(10).optional(),
  seatNo: z.string().max(10).optional(),
  seatType: z.number().int().optional(),
  seatWayType: z.number().int().optional(),
});

function validateInfantGuardianAssociations(passengers: Array<{ type: PassengerType; associatedAdultIndex?: number }>): boolean {
  const adultCount = passengers.filter((p) => p.type === PassengerType.ADULT).length;
  const infants = passengers.filter((p) => p.type === PassengerType.INFANT);
  if (adultCount < 1) return false;
  if (infants.length > adultCount) return false;

  const assignedAdultIndices = new Set<number>();
  for (const infant of infants) {
    const idx = infant.associatedAdultIndex;
    if (
      idx === undefined ||
      idx < 0 ||
      idx >= passengers.length ||
      passengers[idx]?.type !== PassengerType.ADULT
    ) {
      return false;
    }
    if (assignedAdultIndices.has(idx)) {
      return false; // Each adult may accompany at most one infant
    }
    assignedAdultIndices.add(idx);
  }
  return true;
}

export const ValidatePassengersSchema = z
  .object({
    traceId: z.string().min(1, 'Trace ID is required'),
    resultIndex: z.string().min(1, 'Result index is required'),
    returnResultIndex: z.preprocess(
      (v) => (v === '' || v === null ? undefined : v),
      z.string().min(1).optional(),
    ),
    departureDate: z.string().regex(ISO_DATE_RE).optional(),
    returnDate: z.preprocess(
      (v) => (v === '' || v === null ? undefined : v),
      z.string().regex(ISO_DATE_RE).optional(),
    ),
    contact: BookingContactSchema,
    gstDetails: BookingGstDetailsSchema.optional(),
    passengers: z.array(PassengerSchema).min(1, 'At least one passenger is required'),
    ssrSelections: z.array(SSRSelectionSchema).default([]),
  })
  .refine((data) => validateInfantGuardianAssociations(data.passengers), {
    message:
      'Invalid passenger distribution: At least one adult is required, infants cannot exceed adults, and each infant must be assigned to a distinct adult.',
    path: ['passengers'],
  });

export const CreateBookingDraftSchema = z
  .object({
    traceId: z.string().min(1, 'Trace ID is required'),
    resultIndex: z.string().min(1, 'Result index is required'),
    returnResultIndex: z.preprocess(
      (v) => (v === '' || v === null ? undefined : v),
      z.string().min(1).optional(),
    ),
    contact: BookingContactSchema,
    gstDetails: BookingGstDetailsSchema.optional(),
    passengers: z.array(PassengerSchema).min(1, 'At least one passenger is required'),
    ssrSelections: z.array(SSRSelectionSchema).default([]),
    paymentMethod: z.enum(['BUSINESS_WALLET', 'ONLINE_GATEWAY']).default('ONLINE_GATEWAY'),
    flightDetails: z
      .object({
        airlineCode: z.string().min(2),
        airlineName: z.string().min(2),
        flightNumber: z.string().min(1),
        isLcc: z.boolean().default(true),
        returnIsLcc: z.boolean().optional(),
        returnAirlineCode: z.string().min(2).optional(),
        returnAirlineName: z.string().min(1).optional(),
        returnFlightNumber: z.string().min(1).optional(),
        origin: z.string().length(3),
        destination: z.string().length(3),
        departureDate: z.string(),
        returnDate: z.string().optional().nullable(),
        totalAmount: z.number().positive(),
        baseFare: z.number().nonnegative(),
        taxes: z.number().nonnegative(),
        currency: z.string().default('INR'),
        segments: z
          .array(
            z.object({
              tripIndicator: z.number().int().min(1).max(2).optional(),
              airlineCode: z.string().min(2),
              airlineName: z.string().min(1),
              flightNumber: z.string().min(1),
              craft: z.string().optional().nullable(),
              originAirport: z.string().length(3),
              originTerminal: z.string().optional().nullable(),
              destinationAirport: z.string().length(3),
              destinationTerminal: z.string().optional().nullable(),
              departureTime: z.string().optional().nullable(),
              arrivalTime: z.string().optional().nullable(),
              durationMinutes: z.number().int().positive().optional(),
              baggageAllowance: z.string().optional().nullable(),
              cabinBaggage: z.string().optional().nullable(),
            }),
          )
          .optional(),
      })
      .optional(),
  })
  .refine((data) => validateInfantGuardianAssociations(data.passengers), {
    message:
      'Invalid passenger configuration: Must contain at least 1 adult, infants cannot exceed adults, and each infant must be linked to a distinct adult.',
    path: ['passengers'],
  });

export const SSRRequestSchema = z.object({
  traceId: z.string().min(1, 'Trace ID is required'),
  resultIndex: z.string().min(1, 'Result index is required'),
});

export const ConfirmBookingSchema = z.object({
  bookingReference: z.string().min(3, 'Booking reference is required'),
  paymentMethod: z.enum(['ONLINE_GATEWAY', 'BUSINESS_WALLET']).default('ONLINE_GATEWAY'),
  paymentDetails: z
    .object({
      gatewayOrderId: z.string().optional(),
      gatewayPaymentId: z.string().optional(),
      gatewaySignature: z.string().optional(),
      cardNumberMasked: z.string().optional(),
    })
    .optional(),
  agreeTerms: z.boolean().refine((val) => val === true, {
    message: 'You must agree to the airline fare rules and cancellation terms',
  }),
});

export type PassengerInput = z.infer<typeof PassengerSchema>;
export type BookingContactInput = z.infer<typeof BookingContactSchema>;
export type SSRSelectionInput = z.infer<typeof SSRSelectionSchema>;
export type ValidatePassengersInput = z.infer<typeof ValidatePassengersSchema>;
export type CreateBookingDraftInput = z.infer<typeof CreateBookingDraftSchema>;
export type SSRRequestInput = z.infer<typeof SSRRequestSchema>;
export type ConfirmBookingInput = z.infer<typeof ConfirmBookingSchema>;
