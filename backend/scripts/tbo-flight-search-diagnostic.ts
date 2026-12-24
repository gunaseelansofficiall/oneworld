import * as dotenv from 'dotenv';
import * as path from 'path';

// Load local .env only when environment variables are not already injected by Railway/runtime
dotenv.config({ path: path.resolve(__dirname, '../.env') });

import { TboClient } from '../src/integrations/tbo/tbo.client';
import { TboLoggerService } from '../src/integrations/tbo/tbo-logger.service';

function sanitizeErrorMessage(raw: unknown): string {
  const text = String(raw || 'Unknown TBO error');
  return text
    .replace(/TokenId["':=\s]+[^\s,"'}]+/gi, 'TokenId=[REDACTED]')
    .replace(/Password["':=\s]+[^\s,"'}]+/gi, 'Password=[REDACTED]')
    .replace(/UserName["':=\s]+[^\s,"'}]+/gi, 'UserName=[REDACTED]')
    .replace(/ClientId["':=\s]+[^\s,"'}]+/gi, 'ClientId=[REDACTED]');
}

function getFutureDate(daysAhead = 14): string {
  const dt = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000);
  return dt.toISOString().split('T')[0];
}

async function runTboFlightSearchDiagnostic() {
  const tboLogger = new TboLoggerService();
  const tboClient = new TboClient(tboLogger);
  const status = tboClient.getStatus();

  if (status.environment !== 'STAGING') {
    console.log(
      JSON.stringify(
        {
          authenticated: false,
          tboEnvironment: status.environment,
          searchHttpStatus: null,
          tboResponseStatus: null,
          flightResultCount: 0,
          airlineNames: [],
          flightNumbers: [],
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
          authenticated: false,
          tboEnvironment: status.environment,
          searchHttpStatus: httpStatus,
          tboResponseStatus: authError?.response?.data?.Status ?? null,
          flightResultCount: 0,
          airlineNames: [],
          flightNumbers: [],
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
    const departureDate = getFutureDate(14);
    const searchRes: any = await tboClient.search(
      {
        origin: 'DEL',
        destination: 'BOM',
        departureDate,
        adultCount: 1,
        childCount: 0,
        infantCount: 0,
        cabinClass: 2, // Economy
        journeyType: 1, // One-Way
      },
      'redacted-logs',
    );

    const responseObj = searchRes?.Response || {};
    const tboResponseStatus = responseObj?.ResponseStatus ?? null;
    const rawGroups: any[] = Array.isArray(responseObj?.Results) ? responseObj.Results : [];
    const itineraries: any[] = Array.isArray(rawGroups[0]) ? rawGroups[0] : rawGroups;

    const airlineNameSet = new Set<string>();
    const flightNumberList: string[] = [];

    for (const item of itineraries) {
      const segs = Array.isArray(item?.Segments?.[0])
        ? item.Segments[0]
        : Array.isArray(item?.Segments)
          ? item.Segments
          : [];
      const firstSeg = segs[0] || {};
      const airline = firstSeg?.Airline || {};

      if (airline?.AirlineName) {
        airlineNameSet.add(String(airline.AirlineName));
      }
      if (airline?.FlightNumber) {
        const code = airline?.AirlineCode ? String(airline.AirlineCode) : '';
        const num = String(airline.FlightNumber);
        flightNumberList.push(`${code}${num}`);
      }
    }

    const tboErrMsg = responseObj?.Error?.ErrorMessage
      ? sanitizeErrorMessage(responseObj.Error.ErrorMessage)
      : null;

    console.log(
      JSON.stringify(
        {
          authenticated,
          tboEnvironment: status.environment,
          searchHttpStatus: 200,
          tboResponseStatus,
          flightResultCount: itineraries.length,
          airlineNames: Array.from(airlineNameSet),
          flightNumbers: flightNumberList.slice(0, 20),
          errorMessage: tboResponseStatus === 1 ? null : tboErrMsg,
        },
        null,
        2,
      ),
    );
  } catch (searchError: any) {
    const httpStatus = Number(searchError?.response?.status) || null;
    const rawMsg =
      searchError?.response?.data?.Response?.Error?.ErrorMessage ||
      searchError?.message ||
      'TBO search failed';

    console.log(
      JSON.stringify(
        {
          authenticated,
          tboEnvironment: status.environment,
          searchHttpStatus: httpStatus,
          tboResponseStatus: searchError?.response?.data?.Response?.ResponseStatus ?? null,
          flightResultCount: 0,
          airlineNames: [],
          flightNumbers: [],
          errorMessage: sanitizeErrorMessage(rawMsg),
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  }
}

runTboFlightSearchDiagnostic();
