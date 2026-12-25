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

async function runTboStagingFareQuoteDiagnostic() {
  const tboLogger = new TboLoggerService();
  const tboClient = new TboClient(tboLogger);
  const status = tboClient.getStatus();

  if (status.environment !== 'STAGING') {
    console.log(
      JSON.stringify(
        {
          tboEnvironment: status.environment,
          authenticated: false,
          searchStatus: 'ABORTED',
          selectedAirline: null,
          selectedFlightNumber: null,
          fareQuoteHttpStatus: null,
          fareQuoteResponseStatus: null,
          isPriceChanged: null,
          isRefundable: null,
          totalFare: null,
          currency: null,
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
    const httpStatus = Number(authError?.response?.status) || null;
    const rawMsg =
      authError?.response?.data?.Error?.ErrorMessage ||
      authError?.message ||
      'TBO authentication failed';

    console.log(
      JSON.stringify(
        {
          tboEnvironment: status.environment,
          authenticated: false,
          searchStatus: 'SKIPPED',
          selectedAirline: null,
          selectedFlightNumber: null,
          fareQuoteHttpStatus: httpStatus,
          fareQuoteResponseStatus: null,
          isPriceChanged: null,
          isRefundable: null,
          totalFare: null,
          currency: null,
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
            tboEnvironment: status.environment,
            authenticated,
            searchStatus: searchResponseStatus ?? 'FAILED',
            selectedAirline: null,
            selectedFlightNumber: null,
            fareQuoteHttpStatus: null,
            fareQuoteResponseStatus: null,
            isPriceChanged: null,
            isRefundable: null,
            totalFare: null,
            currency: null,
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
          tboEnvironment: status.environment,
          authenticated,
          searchStatus: 'FAILED',
          selectedAirline: null,
          selectedFlightNumber: null,
          fareQuoteHttpStatus: null,
          fareQuoteResponseStatus: null,
          isPriceChanged: null,
          isRefundable: null,
          totalFare: null,
          currency: null,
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
    const fqRes: any = await tboClient.fareQuote(traceId, resultIndex, 'redacted-logs');
    const fqObj = fqRes?.Response || {};
    const fqResults = fqObj?.Results || null;
    const fareQuoteResponseStatus = fqObj?.ResponseStatus ?? null;
    const isPriceChanged =
      typeof fqObj?.IsPriceChanged === 'boolean' ? fqObj.IsPriceChanged : null;
    const isRefundable =
      typeof fqResults?.IsRefundable === 'boolean' ? fqResults.IsRefundable : null;
    const fare = fqResults?.Fare || {};
    const totalFare =
      fare?.PublishedFare !== undefined && fare?.PublishedFare !== null
        ? Number(fare.PublishedFare)
        : null;
    const currency = fare?.Currency ? String(fare.Currency) : null;

    const fqErr = fqObj?.Error?.ErrorMessage
      ? sanitizeErrorMessage(fqObj.Error.ErrorMessage)
      : null;

    console.log(
      JSON.stringify(
        {
          tboEnvironment: status.environment,
          authenticated,
          searchStatus: 'SUCCESS',
          selectedAirline,
          selectedFlightNumber,
          fareQuoteHttpStatus: 200,
          fareQuoteResponseStatus,
          isPriceChanged,
          isRefundable,
          totalFare,
          currency,
          errorMessage: fareQuoteResponseStatus === 1 ? null : fqErr,
        },
        null,
        2,
      ),
    );
  } catch (fqError: any) {
    const httpStatus = Number(fqError?.response?.status) || null;
    const rawMsg =
      fqError?.response?.data?.Response?.Error?.ErrorMessage ||
      fqError?.message ||
      'TBO FareQuote failed';

    console.log(
      JSON.stringify(
        {
          tboEnvironment: status.environment,
          authenticated,
          searchStatus: 'SUCCESS',
          selectedAirline,
          selectedFlightNumber,
          fareQuoteHttpStatus: httpStatus,
          fareQuoteResponseStatus: fqError?.response?.data?.Response?.ResponseStatus ?? null,
          isPriceChanged: null,
          isRefundable: null,
          totalFare: null,
          currency: null,
          errorMessage: sanitizeErrorMessage(rawMsg),
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  }
}

runTboStagingFareQuoteDiagnostic();
