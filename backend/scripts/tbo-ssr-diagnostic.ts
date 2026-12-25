import * as dotenv from 'dotenv';
import * as path from 'path';

// Load local .env only when environment variables are not already injected by Railway/runtime
dotenv.config({ path: path.resolve(__dirname, '../.env') });

import { TboClient } from '../src/integrations/tbo/tbo.client';
import { TboLoggerService } from '../src/integrations/tbo/tbo-logger.service';

const DIAGNOSTIC_DATE = '2027-01-07';

function sanitizeErrorMessage(raw: unknown): string {
  const text = String(raw || 'Unknown TBO error');
  return text
    .replace(/TokenId["':=\s]+[^\s,"'}]+/gi, 'TokenId=[REDACTED]')
    .replace(/Password["':=\s]+[^\s,"'}]+/gi, 'Password=[REDACTED]')
    .replace(/UserName["':=\s]+[^\s,"'}]+/gi, 'UserName=[REDACTED]')
    .replace(/ClientId["':=\s]+[^\s,"'}]+/gi, 'ClientId=[REDACTED]');
}

async function runTboStagingSsrDiagnostic() {
  const tboLogger = new TboLoggerService();
  const tboClient = new TboClient(tboLogger);
  const status = tboClient.getStatus();

  if (status.environment !== 'STAGING') {
    console.log(
      JSON.stringify(
        {
          authenticated: false,
          tboEnvironment: status.environment,
          searchStatus: 'ABORTED',
          selectedAirline: null,
          selectedFlightNumber: null,
          fareQuoteResponseStatus: null,
          ssrHttpStatus: null,
          ssrResponseStatus: null,
          baggageOptions: [],
          mealOptions: [],
          seatInformation: null,
          errorMessage: 'Aborted: diagnostic is strictly restricted to STAGING.',
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
    return;
  }

  let authenticated = false;
  try {
    await tboClient.authenticate(true);
    authenticated = true;
  } catch (authError: any) {
    const rawMsg =
      authError?.response?.data?.Error?.ErrorMessage ||
      authError?.message ||
      'TBO authentication failed';

    console.log(
      JSON.stringify(
        {
          authenticated: false,
          tboEnvironment: status.environment,
          searchStatus: 'SKIPPED',
          selectedAirline: null,
          selectedFlightNumber: null,
          fareQuoteResponseStatus: null,
          ssrHttpStatus: null,
          ssrResponseStatus: null,
          baggageOptions: [],
          mealOptions: [],
          seatInformation: null,
          errorMessage: sanitizeErrorMessage(rawMsg),
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
    return;
  }

  let traceId = '';
  let resultIndex = '';
  let selectedAirline: string | null = null;
  let selectedFlightNumber: string | null = null;

  try {
    const searchRes: any = await tboClient.search(
      {
        origin: 'DEL',
        destination: 'BOM',
        departureDate: DIAGNOSTIC_DATE,
        adultCount: 1,
        childCount: 0,
        infantCount: 0,
        cabinClass: 2, // Economy
        journeyType: 1, // One-Way
      },
      'redacted-logs',
    );

    const searchObj = searchRes?.Response || {};
    const searchResponseStatus = searchObj?.ResponseStatus ?? null;
    traceId = searchObj?.TraceId ? String(searchObj.TraceId) : '';
    const rawGroups: any[] = Array.isArray(searchObj?.Results) ? searchObj.Results : [];
    const itineraries: any[] = Array.isArray(rawGroups[0]) ? rawGroups[0] : rawGroups;
    const firstOffer = itineraries.find((item) => Boolean(item?.ResultIndex));

    if (searchResponseStatus !== 1 || !traceId || !firstOffer?.ResultIndex) {
      const searchErr = searchObj?.Error?.ErrorMessage
        ? sanitizeErrorMessage(searchObj.Error.ErrorMessage)
        : 'No valid flight ResultIndex returned from Search.';
      console.log(
        JSON.stringify(
          {
            authenticated,
            tboEnvironment: status.environment,
            searchStatus: searchResponseStatus ?? 'FAILED',
            selectedAirline: null,
            selectedFlightNumber: null,
            fareQuoteResponseStatus: null,
            ssrHttpStatus: null,
            ssrResponseStatus: null,
            baggageOptions: [],
            mealOptions: [],
            seatInformation: null,
            errorMessage: searchErr,
          },
          null,
          2,
        ),
      );
      process.exitCode = 1;
      return;
    }

    resultIndex = String(firstOffer.ResultIndex);
    const segs = Array.isArray(firstOffer?.Segments?.[0])
      ? firstOffer.Segments[0]
      : Array.isArray(firstOffer?.Segments)
        ? firstOffer.Segments
        : [];
    const firstSeg = segs[0] || {};
    const airline = firstSeg?.Airline || {};
    selectedAirline = airline?.AirlineName
      ? String(airline.AirlineName)
      : airline?.AirlineCode
        ? String(airline.AirlineCode)
        : firstOffer?.ValidatingAirline
          ? String(firstOffer.ValidatingAirline)
          : null;
    selectedFlightNumber = airline?.FlightNumber
      ? `${airline?.AirlineCode || ''}${airline.FlightNumber}`
      : null;
  } catch (searchError: any) {
    const rawMsg =
      searchError?.response?.data?.Response?.Error?.ErrorMessage ||
      searchError?.message ||
      'TBO search failed';
    console.log(
      JSON.stringify(
        {
          authenticated,
          tboEnvironment: status.environment,
          searchStatus: 'FAILED',
          selectedAirline: null,
          selectedFlightNumber: null,
          fareQuoteResponseStatus: null,
          ssrHttpStatus: null,
          ssrResponseStatus: null,
          baggageOptions: [],
          mealOptions: [],
          seatInformation: null,
          errorMessage: sanitizeErrorMessage(rawMsg),
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
    return;
  }

  let effectiveResultIndex = resultIndex;
  let fareQuoteResponseStatus: number | null = null;
  try {
    const fqRes: any = await tboClient.fareQuote(traceId, resultIndex, 'redacted-logs');
    const fqObj = fqRes?.Response || {};
    fareQuoteResponseStatus = fqObj?.ResponseStatus ?? null;

    if (fareQuoteResponseStatus !== 1 || !fqObj?.Results) {
      const fqErr = fqObj?.Error?.ErrorMessage
        ? sanitizeErrorMessage(fqObj.Error.ErrorMessage)
        : 'FareQuote did not succeed; SSR call skipped.';
      console.log(
        JSON.stringify(
          {
            authenticated,
            tboEnvironment: status.environment,
            searchStatus: 'SUCCESS',
            selectedAirline,
            selectedFlightNumber,
            fareQuoteResponseStatus,
            ssrHttpStatus: null,
            ssrResponseStatus: null,
            baggageOptions: [],
            mealOptions: [],
            seatInformation: null,
            errorMessage: fqErr,
          },
          null,
          2,
        ),
      );
      process.exitCode = 1;
      return;
    }

    if (fqObj?.Results?.ResultIndex) {
      effectiveResultIndex = String(fqObj.Results.ResultIndex);
    }
  } catch (fqError: any) {
    const rawMsg =
      fqError?.response?.data?.Response?.Error?.ErrorMessage ||
      fqError?.message ||
      'TBO FareQuote failed';
    console.log(
      JSON.stringify(
        {
          authenticated,
          tboEnvironment: status.environment,
          searchStatus: 'SUCCESS',
          selectedAirline,
          selectedFlightNumber,
          fareQuoteResponseStatus: fqError?.response?.data?.Response?.ResponseStatus ?? null,
          ssrHttpStatus: null,
          ssrResponseStatus: null,
          baggageOptions: [],
          mealOptions: [],
          seatInformation: null,
          errorMessage: sanitizeErrorMessage(rawMsg),
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
    return;
  }

  try {
    const ssrRes: any = await tboClient.ssr(traceId, effectiveResultIndex, 'redacted-logs');
    const ssrObj = ssrRes?.Response || {};
    const ssrResponseStatus = ssrObj?.ResponseStatus ?? null;

    const rawBaggageList: any[] = Array.isArray(ssrObj?.Baggage?.[0])
      ? ssrObj.Baggage[0]
      : Array.isArray(ssrObj?.Baggage)
        ? ssrObj.Baggage
        : [];
    const baggageOptions = rawBaggageList.map((b: any) => ({
      code: b?.Code ?? null,
      weight: b?.Weight ?? null,
      price: b?.Price ?? null,
      currency: b?.Currency ?? null,
      description: b?.Description ?? null,
    }));

    const rawMealList: any[] = Array.isArray(ssrObj?.MealDynamic?.[0])
      ? ssrObj.MealDynamic[0]
      : Array.isArray(ssrObj?.MealDynamic)
        ? ssrObj.MealDynamic
        : Array.isArray(ssrObj?.Meal)
          ? ssrObj.Meal
          : [];
    const mealOptions = rawMealList.map((m: any) => ({
      code: m?.Code ?? null,
      description: m?.Description ?? m?.AirlineDescription ?? null,
      price: m?.Price ?? null,
      currency: m?.Currency ?? null,
    }));

    const seatSegments: any[] = Array.isArray(ssrObj?.SeatDynamic) ? ssrObj.SeatDynamic : [];
    let totalSeats = 0;
    let availableSeats = 0;
    for (const seg of seatSegments) {
      const rows = Array.isArray(seg?.SegmentSeat) ? seg.SegmentSeat : [];
      for (const row of rows) {
        const seats = Array.isArray(row?.RowSeats) ? row.RowSeats : [];
        totalSeats += seats.length;
        for (const s of seats) {
          if (s?.AvailablityType === 1 || s?.AvailablityType === 0) {
            availableSeats += 1;
          }
        }
      }
    }

    const seatInformation =
      seatSegments.length > 0
        ? {
            segmentCount: seatSegments.length,
            totalSeats,
            availableSeats,
          }
        : null;

    const ssrErr = ssrObj?.Error?.ErrorMessage
      ? sanitizeErrorMessage(ssrObj.Error.ErrorMessage)
      : null;

    console.log(
      JSON.stringify(
        {
          authenticated,
          tboEnvironment: status.environment,
          searchStatus: 'SUCCESS',
          selectedAirline,
          selectedFlightNumber,
          fareQuoteResponseStatus,
          ssrHttpStatus: 200,
          ssrResponseStatus,
          baggageOptions,
          mealOptions,
          seatInformation,
          errorMessage: ssrResponseStatus === 1 ? null : ssrErr,
        },
        null,
        2,
      ),
    );
  } catch (ssrError: any) {
    const httpStatus = Number(ssrError?.response?.status) || null;
    const rawMsg =
      ssrError?.response?.data?.Response?.Error?.ErrorMessage ||
      ssrError?.message ||
      'TBO SSR failed';

    console.log(
      JSON.stringify(
        {
          authenticated,
          tboEnvironment: status.environment,
          searchStatus: 'SUCCESS',
          selectedAirline,
          selectedFlightNumber,
          fareQuoteResponseStatus,
          ssrHttpStatus: httpStatus,
          ssrResponseStatus: ssrError?.response?.data?.Response?.ResponseStatus ?? null,
          baggageOptions: [],
          mealOptions: [],
          seatInformation: null,
          errorMessage: sanitizeErrorMessage(rawMsg),
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  }
}

runTboStagingSsrDiagnostic();
