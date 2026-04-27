import {
  Injectable,
  InternalServerErrorException,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CreateAddressDto } from '../../../module/address/dto/create-address.dto';

export interface Coordinates {
  latitude: number;
  longitude: number;
}

export interface GeocodeResult {
  latitude: number;
  longitude: number;
  formattedAddress: string;
  confidence: number;
  queryUsed: string;
}

export interface ReverseGeocodeResult {
  formattedAddress: string;
  components: Record<string, unknown>;
}

interface OpenCageResult {
  formatted: string;
  geometry: { lat: number; lng: number };
  confidence?: number;
  components?: Record<string, unknown>;
}

interface GeocodeQueryCandidate {
  source:
    | 'addressLine2'
    | 'addressLine2-no-pincode'
    | 'landmark'
    | 'addressLine1'
    | 'fallback';
  query: string;
}

interface CacheEntry<T> {
  expiresAt: number;
  value: T;
}

@Injectable()
export class OpenCageService implements OnModuleInit {
  private readonly logger = new Logger(OpenCageService.name);
  private readonly apiKey: string | null;
  private readonly baseUrl: string;
  private readonly cacheTtlMs: number;
  private readonly cache = new Map<string, CacheEntry<unknown>>();

  constructor(private readonly configService: ConfigService) {
    const key = this.configService.get<string>('OPENCAGE_API_KEY');
    this.apiKey = key?.trim() || null;
    this.baseUrl =
      this.configService.get<string>('OPENCAGE_BASE_URL') ||
      'https://api.opencagedata.com/geocode/v1/json';
    this.cacheTtlMs = Number(
      this.configService.get<string>('OPENCAGE_CACHE_TTL_MS') || '300000',
    );
  }

  async onModuleInit(): Promise<void> {
    if (!this.apiKey) {
      this.logger.error('OpenCage API key is missing (OPENCAGE_API_KEY).');
      return;
    }

    const isConnected = await this.verifyConnection();
    if (isConnected) {
      this.logger.log('✅ OpenCage API connected successfully.');
      return;
    }

    this.logger.error('OpenCage API is not connected.');
  }

  async geocodeAddress(
    dto: CreateAddressDto,
    city?: any,
  ): Promise<GeocodeResult> {
    if (dto.latitude !== undefined && dto.longitude !== undefined) {
      const cacheKey = `geocode:manual:${dto.latitude},${dto.longitude}`;
      const cached = this.getFromCache<GeocodeResult>(cacheKey);
      if (cached) {
        return cached;
      }

      const reverseGeocode = await this.reverseGeocode({
        latitude: dto.latitude,
        longitude: dto.longitude,
      });

      const result: GeocodeResult = {
        latitude: dto.latitude,
        longitude: dto.longitude,
        formattedAddress: reverseGeocode.formattedAddress,
        confidence: 10,
        queryUsed: 'manual coordinates',
      };

      this.setInCache(cacheKey, result);
      return result;
    }

    const proximity = this.getProximity(city);
    const candidates = this.buildGeocodeQueries(dto, city);

    if (!candidates.length) {
      throw new InternalServerErrorException(
        'Address is required for geocoding.',
      );
    }

    for (const candidate of candidates) {
      const cacheKey = `geocode:${candidate.source}:${candidate.query.toLowerCase()}:${proximity ?? 'none'}`;
      const cached = this.getFromCache<GeocodeResult>(cacheKey);
      if (cached) {
        this.logger.log(
          `OpenCage cache hit | source=${candidate.source} | query=${candidate.query}`,
        );
        return cached;
      }

      this.logger.log(
        `OpenCage query | source=${candidate.source} | query=${candidate.query}`,
      );

      const data = await this.requestOpenCage({
        q: candidate.query,
        countrycode: 'in',
        limit: '5',
        no_annotations: '1',
        ...(proximity && { proximity }),
      });

      const selected = this.selectBestResult(data.results || [], city);
      if (!selected) {
        this.logger.log(
          `OpenCage no high-confidence result | source=${candidate.source} | query=${candidate.query}`,
        );
        continue;
      }

      this.logger.log(
        `OpenCage selected | source=${candidate.source} | confidence=${selected.confidence} | formatted=${selected.formatted}`,
      );

      const result: GeocodeResult = {
        latitude: selected.geometry.lat,
        longitude: selected.geometry.lng,
        formattedAddress: selected.formatted,
        confidence: selected.confidence ?? 0,
        queryUsed: candidate.source,
      };

      this.setInCache(cacheKey, result);
      return result;
    }

    const fallbackLatitude = this.toNumber(city?.latitude);
    const fallbackLongitude = this.toNumber(city?.longitude);

    if (fallbackLatitude !== null && fallbackLongitude !== null) {
      const result: GeocodeResult = {
        latitude: fallbackLatitude,
        longitude: fallbackLongitude,
        formattedAddress: [city?.name, city?.state?.name, city?.country?.name]
          .filter(Boolean)
          .join(', '),
        confidence: 0,
        queryUsed: 'fallback city center',
      };

      this.logger.log(
        `OpenCage fallback to city center | confidence=0 | formatted=${result.formattedAddress}`,
      );

      return result;
    }

    throw new InternalServerErrorException(
      'Geocoding failed: no results found for the provided address.',
    );
  }

  async reverseGeocode(
    coordinates: Coordinates,
  ): Promise<ReverseGeocodeResult> {
    const cacheKey = `reverse:${coordinates.latitude},${coordinates.longitude}`;
    const cached = this.getFromCache<ReverseGeocodeResult>(cacheKey);
    if (cached) {
      return cached;
    }

    const data = await this.requestOpenCage({
      q: `${coordinates.latitude},${coordinates.longitude}`,
    });
    const first = data.results?.[0];

    if (!first) {
      throw new InternalServerErrorException(
        'Reverse geocoding failed: no results found for the provided coordinates.',
      );
    }

    const result: ReverseGeocodeResult = {
      formattedAddress: first.formatted,
      components: first.components || {},
    };

    this.setInCache(cacheKey, result);
    return result;
  }

  private async verifyConnection(): Promise<boolean> {
    try {
      const data = await this.requestOpenCage({
        q: '0,0',
        no_annotations: '1',
      });
      return (data.status?.code || 500) < 400;
    } catch {
      return false;
    }
  }

  private ensureApiKey(): string {
    if (!this.apiKey) {
      throw new InternalServerErrorException(
        'OpenCage API key is missing. Please set OPENCAGE_API_KEY.',
      );
    }

    return this.apiKey;
  }

  private async requestOpenCage(params: Record<string, string>) {
    const url = new URL(this.baseUrl);
    url.searchParams.set('key', this.ensureApiKey());
    url.searchParams.set('limit', params.limit || '5');
    url.searchParams.set('no_annotations', '1');

    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }

    let response: Response;
    try {
      response = await fetch(url.toString());
    } catch {
      throw new InternalServerErrorException(
        'Failed to connect to OpenCage geocoding service.',
      );
    }

    if (!response.ok) {
      throw new InternalServerErrorException(
        `OpenCage API request failed with status ${response.status}.`,
      );
    }

    const data = (await response.json()) as {
      status?: { code?: number; message?: string };
      results?: OpenCageResult[];
    };

    if ((data.status?.code || 500) >= 400) {
      throw new InternalServerErrorException(
        data.status?.message || 'OpenCage API returned an error.',
      );
    }

    return data;
  }

  private buildGeocodeQueries(
    dto: CreateAddressDto,
    city: any,
  ): GeocodeQueryCandidate[] {
    const cityName = city?.name?.trim() ?? '';
    const stateName = city?.state?.name?.trim() ?? '';
    const countryName = city?.country?.name?.trim() || 'India';
    const queries: GeocodeQueryCandidate[] = [];

    const addressLine2 = dto.addressLine2?.trim();

    if (addressLine2) {
      const baseLower = addressLine2.toLowerCase();
      const alreadyHasCity =
        cityName && baseLower.includes(cityName.toLowerCase());
      const alreadyHasState =
        stateName && baseLower.includes(stateName.toLowerCase());

      if (alreadyHasCity && alreadyHasState) {
        const selfContained = [addressLine2, dto.pincode?.trim(), countryName]
          .filter(Boolean)
          .join(', ');
        queries.push({ source: 'addressLine2', query: selfContained });

        const selfContainedNoPincode = [addressLine2, countryName]
          .filter(Boolean)
          .join(', ');
        queries.push({
          source: 'addressLine2-no-pincode',
          query: selfContainedNoPincode,
        });
      } else {
        const parts = [
          addressLine2,
          dto.pincode?.trim(),
          !alreadyHasCity ? cityName : null,
          !alreadyHasState ? stateName : null,
          countryName,
        ]
          .filter(Boolean)
          .join(', ');
        queries.push({ source: 'addressLine2', query: parts });

        const partsNoPincode = [
          addressLine2,
          !alreadyHasCity ? cityName : null,
          !alreadyHasState ? stateName : null,
          countryName,
        ]
          .filter(Boolean)
          .join(', ');

        if (partsNoPincode !== parts) {
          queries.push({
            source: 'addressLine2-no-pincode',
            query: partsNoPincode,
          });
        }
      }
    }

    const landmarkBase = dto.landmark?.trim();
    const landmarkIsUseless =
      !landmarkBase ||
      landmarkBase.toLowerCase() === cityName.toLowerCase() ||
      landmarkBase.toLowerCase() === stateName.toLowerCase() ||
      landmarkBase.toLowerCase() === `${cityName}, ${stateName}`.toLowerCase();

    if (landmarkBase && !landmarkIsUseless) {
      const landmarkQuery = [landmarkBase, cityName, stateName, countryName]
        .filter(Boolean)
        .join(', ');
      queries.push({ source: 'landmark', query: landmarkQuery });
    }

    const addressLine1Base = dto.addressLine1?.trim();
    if (addressLine1Base) {
      const addressLine1Query = [
        addressLine1Base,
        cityName,
        stateName,
        countryName,
      ]
        .filter(Boolean)
        .join(', ');
      queries.push({ source: 'addressLine1', query: addressLine1Query });
    }

    if (!queries.length) {
      const fallback = [cityName, stateName, countryName]
        .filter(Boolean)
        .join(', ')
        .trim();
      if (fallback) {
        queries.push({ source: 'fallback', query: fallback });
      }
    }

    return queries;
  }

  private selectBestResult(
    results: OpenCageResult[],
    city: any,
  ): OpenCageResult | null {
    const cityName = String(city?.name || '').toLowerCase();
    const stateName = String(city?.state?.name || '').toLowerCase();
    const countryName = 'india';

    const scoredResults = results
      .map((result) => {
        const confidence = result.confidence ?? 0;
        const resultCity = String(
          result.components?.city ||
            result.components?.town ||
            result.components?.village ||
            result.components?.municipality ||
            '',
        ).toLowerCase();
        const resultState = String(
          result.components?.state || '',
        ).toLowerCase();
        const resultCountry = String(
          result.components?.country || '',
        ).toLowerCase();

        let matchScore = 0;
        if (resultCity && resultCity === cityName) matchScore += 3;
        if (resultState && resultState === stateName) matchScore += 2;
        if (resultCountry && resultCountry === countryName) matchScore += 1;

        return { result, confidence, matchScore };
      })
      .filter(
        ({ confidence, matchScore }) => confidence >= 5 || matchScore >= 3,
      )
      .sort((a, b) => {
        if (b.matchScore !== a.matchScore) {
          return b.matchScore - a.matchScore;
        }

        return b.confidence - a.confidence;
      });

    return scoredResults[0]?.result ?? null;
  }

  private getProximity(city?: any): string | null {
    const latitude = this.toNumber(city?.latitude);
    const longitude = this.toNumber(city?.longitude);

    if (latitude === null || longitude === null) {
      return null;
    }

    return `${latitude},${longitude}`;
  }

  private toNumber(value: unknown): number | null {
    if (value === null || value === undefined) {
      return null;
    }

    const numericValue = Number(value);
    if (Number.isNaN(numericValue)) {
      return null;
    }

    return numericValue;
  }

  private getFromCache<T>(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) {
      return null;
    }

    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }

    return entry.value as T;
  }

  private setInCache<T>(key: string, value: T): void {
    this.cache.set(key, {
      value,
      expiresAt: Date.now() + this.cacheTtlMs,
    });
  }
}
