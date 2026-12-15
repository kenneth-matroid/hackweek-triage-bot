/* eslint-disable compat/compat */
/* eslint-disable no-magic-numbers */
import React from 'react';
import {
  RecentDetections,
  SOUND_ENABLED_KEY,
  type Props,
} from '@matroid/matroid-web/src/legacy-components/frontend/views/dashboard/components/RecentDetections';
import type { PopulatedDetection } from '@matroid/matroid-web/src/legacy-components/frontend/queries/detections/api';
import type { Stream } from '@matroid/types/frontend_schemas';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AbilityContext } from '@matroid/matroid-web/src/contexts/permissions-context';
import type { AppAbility } from '@matroid/types/permissions/types';
import EventEmitter from 'events';
import { playSound } from '@matroid/common/src/client/frontend_utils';
import {
  DETECTOR_TYPES,
  SOCKET_EVENTS,
} from '@matroid/common/src/shared_constants';
import { createKey } from '@matroid/common/dist/client/frontend_utils';
import {
  getCurrentUrl,
  redirect,
} from '@matroid/matroid-web/src/helpers/navigation';
import { getCollectionDetectionUrl } from '@matroid/matroid-web/src/legacy-components/frontend/queries/collections/api';
import { renderWithRouter } from '@matroid/matroid-web/src/helpers/router-test-helper';

// The clip download modal preloads the ffmpeg wasm core when opened; keep it
// inert under jsdom so no real fetch/instantiation is attempted.
jest.mock('@ffmpeg/ffmpeg/dist/ffmpeg.min.js', () => ({
  createFFmpeg: jest.fn(() => ({
    load: jest.fn().mockResolvedValue(null),
    run: jest.fn(),
    FS: jest.fn(),
    isLoaded: () => false,
  })),
}));
//
// Mock the navigation utility
jest.mock('@matroid/matroid-web/src/helpers/navigation', () => ({
  redirect: jest.fn(),
  getCurrentUrl: jest.fn(),
  getCurrentPathname: jest.fn(),
  reload: jest.fn(),
}));

// The kiosk logout confirmation resolves as confirmed.
jest.mock('sweetalert2', () => ({
  fire: jest.fn(() => Promise.resolve({ isConfirmed: true })),
}));
// The recording player is a connected component with its own tests.
jest.mock(
  '@matroid/matroid-web/src/legacy-components/frontend/views/streams/components/stream_viewer/StreamViewerContainer',
  () => ({
    __esModule: true,
    default: () =>
      jest
        .requireActual('react')
        .createElement('div', { 'data-testid': 'stream-viewer' }),
  })
);
jest.mock(
  '@matroid/matroid-web/src/legacy-components/frontend/queries/collections/api',
  () => ({
    ...jest.requireActual(
      '@matroid/matroid-web/src/legacy-components/frontend/queries/collections/api'
    ),
    getCollectionDetectionUrl: jest.fn(() =>
      Promise.resolve({ url: '/similar' })
    ),
  })
);

class ResizeObserverMock {
  observe = jest.fn();
  unobserve = jest.fn();
  disconnect = jest.fn();
  constructor(_callback: unknown) {}
}

class IntersectionObserverMock {
  observe = jest.fn();
  unobserve = jest.fn();
  disconnect = jest.fn();
  takeRecords = jest.fn();
  constructor(_callback: unknown, _options?: unknown) {}
}

window.ResizeObserver =
  ResizeObserverMock as unknown as typeof window.ResizeObserver;
window.IntersectionObserver =
  IntersectionObserverMock as unknown as typeof window.IntersectionObserver;

const MockImageConstructor = class {
  onload: (() => void) | null = null;
  constructor(_width?: number, _height?: number) {
    setTimeout(() => {
      this.onload?.();
    }, 0);
  }
} as unknown as typeof Image;

const createTestSocket = (): Props['socket'] =>
  new EventEmitter() as unknown as Props['socket'];

jest.mock('@matroid/common/src/client/frontend_utils', () => ({
  ...jest.requireActual('@matroid/common/src/client/frontend_utils'),
  playSound: jest.fn(),
  setPrimaryScrollbarVisibility: jest.fn(),
}));

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: jest.fn().mockImplementation((query) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: jest.fn(), // Deprecated
    removeListener: jest.fn(), // Deprecated
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    dispatchEvent: jest.fn(),
  })),
});

describe('<RecentDetections />', () => {
  const detector = {
    _id: 'abc',
    humanName: 'Cat vs. Dog',
    detectorType: DETECTOR_TYPES.DETECT,
    outputToHumanLabel: ['cat', 'dog'],
    outputToClasses: [0, 1],
  };

  const stream = {
    _id: '123',
    name: 'My Stream',
    url: 'url',
  } as Stream;

  const stream2 = {
    _id: '124',
    name: 'My other stream',
    url: 'url',
  } as Stream;

  // feeds_with_detections populates each task's feed as { _id, url }
  const monitoring = {
    _id: '456',
    feed: { _id: stream._id, url: stream.url },
    detection: {
      network: { _id: detector._id },
      labelNamesToDetect: ['cat', 'dog'],
      notificationAlertSounds: ['simple-ding.mp3', 'harp-strum.mp3'],
    },
  };

  const getNewDetection = jest.fn();

  const generateProps = (overrides: Partial<Props> = {}) =>
    ({
      canDownloadAnnotatedDetectionImage: false,
      canUseCollections: true,
      feedTaskCollectionsAutoCreated: true,
      isOutOfCredits: false,
      pageWidth: 1200,
      defaultMonitoringDetector: detector._id,
      detectors: { [detector._id]: detector },
      getFeedRecordingTasks: jest.fn(),
      getUserPermissions: jest.fn(),
      hasMonitorings: true,
      monitoringStreams: [stream, stream2],
      receiveDetections: jest.fn(),
      setPageWidth: jest.fn(),
      shouldDisplay: true,
      viewOnlyStreams: [],
      allStreamsChecked: false,
      visibleStreamIds: new Set([stream._id]),
      setVisibleStreamIds: jest.fn(),
      queryTimes: ['', ''],
      setQueryTimes: jest.fn(),
      detectionsList: [
        generateDetection({
          _id: 'det-1',
        }),
        generateDetection({
          _id: 'det-2',
        }),
      ],
      feedbackByDetectionId: {},
      queryClient: { invalidateQueries: jest.fn() },
      queryKey: '',
      getNewDetection: getNewDetection,
      addDetection: jest.fn(),
      refreshDetections: jest.fn(),
      monitorings: [monitoring],
      visibleMonitoringLabels: {},
      setVisibleMonitoringLabels: jest.fn(),
      metadataFilters: [{ key: '', value: '', equalityAction: '$eq' }],
      setMetadataFilters: jest.fn(),
      onFilterUpdate: jest.fn(),
      ...overrides,
    } as unknown as Props);

  const baseDate = 1660086902765;
  const timestamp = 1660238773302;

  const generateDetection = (
    overrides: Record<string, unknown> = {}
  ): PopulatedDetection => {
    return {
      _id: 'default-det-id',
      notificationStatus: '',
      detectedAt: baseDate,
      detector,
      feedTask: monitoring,
      feed: stream._id,
      screenshotUrl: 'https://example.com/screenshot.jpg',
      imagePredictions: [
        {
          network: detector._id,
          boundingBox: {
            top: 0.1,
            left: 0.1,
            height: 0.1,
            width: 0.1,
          },
          predictions: [
            {
              label: 'dog',
              score: 0.99,
              labelIndex: 1,
            },
          ],
        },
      ],
      ...overrides,
    } as unknown as PopulatedDetection;
  };

  beforeEach(() => {
    jest
      .spyOn(Element.prototype, 'getBoundingClientRect')
      .mockImplementation(() => ({
        width: 120,
        height: 120,
        top: 0,
        left: 0,
        bottom: 0,
        right: 0,
        x: 0,
        y: 0,
        // eslint-disable-next-line @typescript-eslint/no-empty-function
        toJSON: () => {},
      }));
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  it('should render correctly', () => {
    const { baseElement } = renderWithRouter(
      <RecentDetections {...generateProps()} />
    );

    expect(baseElement).toMatchSnapshot();
  });

  it('remembers only the current detection image after viewing many detections', async () => {
    global.Image = MockImageConstructor;
    const ref = React.createRef<RecentDetections>();
    renderWithRouter(<RecentDetections {...generateProps()} ref={ref} />);
    const urls = Array.from(
      { length: 10 },
      (_, i) => `https://example.com/shot-${i}.jpg`
    );

    for (const [i, url] of urls.entries()) {
      act(() => {
        ref.current!.setCurrentDetection(
          generateDetection({ _id: `viewed-${i}`, screenshotUrl: url })
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    expect(ref.current!.state.loadedImageUrl).toBe(urls[urls.length - 1]);
  });

  it('reports live mode changes to the parent', () => {
    global.Image = MockImageConstructor;
    const onLiveModeChange = jest.fn();
    const ref = React.createRef<RecentDetections>();
    const { getByText } = renderWithRouter(
      <RecentDetections {...generateProps({ onLiveModeChange })} ref={ref} />
    );
    act(() => {
      ref.current!.setCurrentDetection(generateDetection({ _id: 'live-1' }));
    });

    fireEvent.click(getByText('Live'));
    expect(onLiveModeChange).toHaveBeenLastCalledWith({
      isLive: true,
      refreshIntervalMs: 0,
    });

    act(() => ref.current!.updateLiveInterval(5));
    expect(onLiveModeChange).toHaveBeenLastCalledWith({
      isLive: true,
      refreshIntervalMs: 5_000,
    });

    act(() => ref.current!.handleClose());
    expect(onLiveModeChange).toHaveBeenLastCalledWith({
      isLive: false,
      refreshIntervalMs: 5_000,
    });
  });

  it('should get new detection', () => {
    const socket = createTestSocket();
    const props = generateProps({ socket });

    renderWithRouter(<RecentDetections {...props} />);

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: generateDetection(),
    });

    expect(props.addDetection).toHaveBeenCalled();
  });

  it('ignores stream notifications that are not detections', () => {
    const socket = createTestSocket();
    const props = generateProps({ socket });

    renderWithRouter(<RecentDetections {...props} />);

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: 'Your stream was restored.',
      topic: 'streams',
    });

    expect(props.getNewDetection).not.toHaveBeenCalled();
    expect(props.addDetection).not.toHaveBeenCalled();
  });

  it('should not get new detection when query times are set', () => {
    const socket = createTestSocket();
    const props = generateProps({
      queryTimes: ['i am a time', 'i am also a time'],
      socket,
    });

    renderWithRouter(<RecentDetections {...props} />);

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
    });

    expect(props.getNewDetection).not.toHaveBeenCalled();
  });

  it('should get new detection when detection is in filtered labels', () => {
    const socket = createTestSocket();
    const props = generateProps({ socket });

    const visibleMonitoringLabels = {
      [createKey(detector._id, monitoring._id)]: new Set([-1, 1]),
    };

    renderWithRouter(
      <RecentDetections
        {...props}
        visibleMonitoringLabels={visibleMonitoringLabels}
      />
    );

    const detection = generateDetection({
      _id: 'i am an id',
      feedTask: monitoring,
      detector: detector,
      imagePredictions: [
        {
          network: detector._id,
          boundingBox: {
            top: 0.3,
            left: 0.5,
            height: 0.1,
            width: 0.1,
          },
          predictions: [
            {
              label: 'dog',
              score: 0.99,
            },
          ],
        },
      ],
      classesDetected: '1',
    });

    const fakeDetection = generateDetection({
      _id: 'i am an id also',
      feedTask: monitoring,
      detector: detector,
      imagePredictions: [],
      isFakeDetection: true,
      classesDetected: '',
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection,
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: fakeDetection,
    });

    expect(props.addDetection).toHaveBeenCalledTimes(2);
  });

  it('should not get new detection when detection is not in filtered labels', () => {
    const socket = createTestSocket();
    const props = generateProps({ socket });

    const visibleMonitoringLabels = {
      [createKey(detector._id, monitoring._id)]: new Set([1]),
    };

    renderWithRouter(
      <RecentDetections
        {...props}
        visibleMonitoringLabels={visibleMonitoringLabels}
      />
    );

    const detection = generateDetection({
      _id: 'i am an id',
      feedTask: monitoring,
      detector: detector,
      imagePredictions: [
        {
          network: detector._id,
          boundingBox: {
            top: 0.3,
            left: 0.5,
            height: 0.1,
            width: 0.1,
          },
          predictions: [
            {
              label: 'dog',
              score: 0.99,
            },
          ],
        },
      ],
      classesDetected: '1',
    });

    const fakeDetection = generateDetection({
      _id: 'i am an id also',
      feedTask: monitoring,
      detector: detector,
      imagePredictions: [],
      isFakeDetection: true,
      classesDetected: '',
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection,
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: fakeDetection,
    });

    expect(props.addDetection).toHaveBeenCalledTimes(1);
  });

  describe('label filters and the stream selection', () => {
    const emitLabelledDetection = (socket, streamId: string) =>
      socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
        message: `new detection while monitoring stream`,
        topic: `streams`,
        link: `/streams/${streamId}/detection/${timestamp}`,
        detection: generateDetection({
          _id: 'labelled-detection',
          feedTask: monitoring,
          detector: detector,
          classesDetected: '1',
        }),
      });

    const renderWithLabelFilter = (visibleStreamIds: Set<string>) => {
      const socket = createTestSocket();
      const props = generateProps({
        socket,
        visibleStreamIds,
        visibleMonitoringLabels: {
          [createKey(detector._id, monitoring._id)]: new Set([1]),
        },
      });
      renderWithRouter(<RecentDetections {...props} />);

      return { socket, props };
    };

    // The detections query drops label filters of monitorings on unselected streams.
    it('ignores a label filter whose monitoring is on an unselected stream', () => {
      const { socket, props } = renderWithLabelFilter(new Set([stream._id]));

      emitLabelledDetection(socket, 'unselected-stream');

      expect(props.addDetection).not.toHaveBeenCalled();
      expect(playSound).not.toHaveBeenCalled();
    });

    it('lets a label filter alone pick the monitoring when no stream is selected', () => {
      const { socket, props } = renderWithLabelFilter(new Set());

      emitLabelledDetection(socket, 'unselected-stream');

      expect(props.addDetection).toHaveBeenCalledTimes(1);
    });
  });

  it('should filter new detections based on metadata filters', () => {
    const socket = createTestSocket();
    const props = generateProps({
      socket,
      metadataFilters: [{ key: 'color', value: 'red', equalityAction: '$eq' }],
    });

    renderWithRouter(<RecentDetections {...props} />);

    // Detection with matching metadata should be added
    const matchingDetection = generateDetection({
      _id: 'matching-detection',
      metadata: { color: 'red' },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: matchingDetection,
    });

    expect(props.addDetection).toHaveBeenCalledTimes(1);
  });

  it('should not add detection when metadata does not match filter', () => {
    const socket = createTestSocket();
    const props = generateProps({
      socket,
      metadataFilters: [{ key: 'color', value: 'red', equalityAction: '$eq' }],
    });

    renderWithRouter(<RecentDetections {...props} />);

    // Detection with non-matching metadata should not be added
    const nonMatchingDetection = generateDetection({
      _id: 'non-matching-detection',
      metadata: { color: 'blue' },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: nonMatchingDetection,
    });

    expect(props.addDetection).not.toHaveBeenCalled();
  });

  it('should not add detection when metadata key is missing', () => {
    const socket = createTestSocket();
    const props = generateProps({
      socket,
      metadataFilters: [{ key: 'color', value: 'red', equalityAction: '$eq' }],
    });

    renderWithRouter(<RecentDetections {...props} />);

    // Detection without the required metadata key should not be added
    const detectionWithoutKey = generateDetection({
      _id: 'detection-without-key',
      metadata: { size: 'large' },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: detectionWithoutKey,
    });

    expect(props.addDetection).not.toHaveBeenCalled();
  });

  it('should support $ne metadata filter', () => {
    const socket = createTestSocket();
    const props = generateProps({
      socket,
      metadataFilters: [{ key: 'color', value: 'red', equalityAction: '$ne' }],
    });

    renderWithRouter(<RecentDetections {...props} />);

    // Detection with different color should be added
    const blueDetection = generateDetection({
      _id: 'blue-detection',
      metadata: { color: 'blue' },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: blueDetection,
    });

    expect(props.addDetection).toHaveBeenCalledTimes(1);

    // Detection with matching color should not be added
    const redDetection = generateDetection({
      _id: 'red-detection',
      metadata: { color: 'red' },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: redDetection,
    });

    expect(props.addDetection).toHaveBeenCalledTimes(1);
  });

  it('should support $regex metadata filter', () => {
    const socket = createTestSocket();
    const props = generateProps({
      socket,
      metadataFilters: [
        { key: 'name', value: 'test', equalityAction: '$regex' },
      ],
    });

    renderWithRouter(<RecentDetections {...props} />);

    // Detection with name containing 'test' should be added
    const matchingDetection = generateDetection({
      _id: 'matching-regex-detection',
      metadata: { name: 'my-test-name' },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: matchingDetection,
    });

    expect(props.addDetection).toHaveBeenCalledTimes(1);

    // Detection without 'test' in name should not be added
    const nonMatchingDetection = generateDetection({
      _id: 'non-matching-regex-detection',
      metadata: { name: 'my-other-name' },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: nonMatchingDetection,
    });

    expect(props.addDetection).toHaveBeenCalledTimes(1);
  });

  it('should support numeric comparison metadata filters', () => {
    const socket = createTestSocket();
    const props = generateProps({
      socket,
      metadataFilters: [{ key: 'count', value: '5', equalityAction: '$gt' }],
    });

    renderWithRouter(<RecentDetections {...props} />);

    // Detection with count > 5 should be added
    const matchingDetection = generateDetection({
      _id: 'matching-gt-detection',
      metadata: { count: '10' },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: matchingDetection,
    });

    expect(props.addDetection).toHaveBeenCalledTimes(1);

    // Detection with count <= 5 should not be added
    const nonMatchingDetection = generateDetection({
      _id: 'non-matching-gt-detection',
      metadata: { count: '3' },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: nonMatchingDetection,
    });

    expect(props.addDetection).toHaveBeenCalledTimes(1);
  });

  it('should apply multiple metadata filters with AND logic', () => {
    const socket = createTestSocket();
    const props = generateProps({
      socket,
      metadataFilters: [
        { key: 'color', value: 'red', equalityAction: '$eq' },
        { key: 'size', value: 'large', equalityAction: '$eq' },
      ],
    });

    renderWithRouter(<RecentDetections {...props} />);

    // Detection matching both filters should be added
    const matchingDetection = generateDetection({
      _id: 'matching-all-detection',
      metadata: { color: 'red', size: 'large' },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: matchingDetection,
    });

    expect(props.addDetection).toHaveBeenCalledTimes(1);

    // Detection matching only one filter should not be added
    const partialMatchDetection = generateDetection({
      _id: 'partial-match-detection',
      metadata: { color: 'red', size: 'small' },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: partialMatchDetection,
    });

    expect(props.addDetection).toHaveBeenCalledTimes(1);
  });

  it('should match $eq filter on array element using dot-notation index', () => {
    const socket = createTestSocket();
    const props = generateProps({
      socket,
      metadataFilters: [{ key: 'text.0', value: 'cat', equalityAction: '$eq' }],
    });

    renderWithRouter(<RecentDetections {...props} />);

    const matchingDetection = generateDetection({
      _id: 'dot-notation-matching-detection',
      metadata: { text: ['cat', 'dog'] },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: matchingDetection,
    });

    expect(props.addDetection).toHaveBeenCalledTimes(1);
  });

  it('should match $eq filter on second array element using dot-notation index', () => {
    const socket = createTestSocket();
    const props = generateProps({
      socket,
      metadataFilters: [{ key: 'text.1', value: 'dog', equalityAction: '$eq' }],
    });

    renderWithRouter(<RecentDetections {...props} />);

    const matchingDetection = generateDetection({
      _id: 'dot-notation-second-element-detection',
      metadata: { text: ['cat', 'dog'] },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: matchingDetection,
    });

    expect(props.addDetection).toHaveBeenCalledTimes(1);
  });

  it('should not match $eq filter when dot-notation index has a different value', () => {
    const socket = createTestSocket();
    const props = generateProps({
      socket,
      metadataFilters: [
        { key: 'text.0', value: 'bird', equalityAction: '$eq' },
      ],
    });

    renderWithRouter(<RecentDetections {...props} />);

    const nonMatchingDetection = generateDetection({
      _id: 'dot-notation-non-matching-detection',
      metadata: { text: ['cat', 'dog'] },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: nonMatchingDetection,
    });

    expect(props.addDetection).not.toHaveBeenCalled();
  });

  it('should not match when dot-notation index is out of bounds', () => {
    const socket = createTestSocket();
    const props = generateProps({
      socket,
      metadataFilters: [{ key: 'text.5', value: 'cat', equalityAction: '$eq' }],
    });

    renderWithRouter(<RecentDetections {...props} />);

    const detection = generateDetection({
      _id: 'dot-notation-out-of-bounds-detection',
      metadata: { text: ['cat', 'dog'] },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection,
    });

    expect(props.addDetection).not.toHaveBeenCalled();
  });

  it('should support dot-notation for nested object access', () => {
    const socket = createTestSocket();
    const props = generateProps({
      socket,
      metadataFilters: [
        { key: 'location.city', value: 'Seattle', equalityAction: '$eq' },
      ],
    });

    renderWithRouter(<RecentDetections {...props} />);

    const matchingDetection = generateDetection({
      _id: 'nested-object-matching-detection',
      metadata: { location: { city: 'Seattle', state: 'WA' } },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: matchingDetection,
    });

    expect(props.addDetection).toHaveBeenCalledTimes(1);
  });

  it('should support $gt filter with dot-notation array index', () => {
    const socket = createTestSocket();
    const props = generateProps({
      socket,
      metadataFilters: [
        { key: 'scores.1', value: '80', equalityAction: '$gt' },
      ],
    });

    renderWithRouter(<RecentDetections {...props} />);

    // scores[1] is 90, which is > 80
    const matchingDetection = generateDetection({
      _id: 'dot-notation-gt-matching-detection',
      metadata: { scores: [50, 90, 70] },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: matchingDetection,
    });

    expect(props.addDetection).toHaveBeenCalledTimes(1);

    // scores[1] is 60, which is not > 80
    const nonMatchingDetection = generateDetection({
      _id: 'dot-notation-gt-non-matching-detection',
      metadata: { scores: [50, 60, 70] },
    });

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: nonMatchingDetection,
    });

    expect(props.addDetection).toHaveBeenCalledTimes(1);
  });

  it('should render range picker', () => {
    const props = generateProps();
    const { getAllByTestId } = renderWithRouter(
      <RecentDetections {...props} />
    );

    expect(getAllByTestId('detection-range-picker')).toHaveLength(2);
  });

  it('should not render range picker on small screen', () => {
    const props = generateProps({ pageWidth: 500 });
    const { queryByTestId } = renderWithRouter(<RecentDetections {...props} />);

    expect(queryByTestId('detection-range-picker')).toBeFalsy();
  });

  it('should only play a sound when audio alerts are enabled', () => {
    jest.useFakeTimers();
    const socket = createTestSocket();

    renderWithRouter(<RecentDetections {...generateProps({ socket })} />);

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      detection: generateDetection(),
    });

    // Should be muted by default
    expect(playSound).not.toHaveBeenCalled();

    // Toggle sound on
    const toggleSoundButton = screen.getByTestId('toggle-sound-btn');
    fireEvent.click(toggleSoundButton);
    // It should play a sound for a visible stream
    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/1660238773302`,
      detection: generateDetection(),
    });

    // should not play sound for fake detection
    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/1660238773303`,
      detection: { isFakeDetection: true },
    });

    // It should not play a sound for a stream that isn't currently visible
    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream2._id}/detection/1660238773302`,
      detection: generateDetection(),
    });

    jest.runAllTimers();

    expect(playSound).toHaveBeenCalledTimes(1);

    // It should persist option to Local Storage
    expect(localStorage.getItem(SOUND_ENABLED_KEY)).toEqual('true');
  });

  it('should play sound when no filters are set', () => {
    jest.useFakeTimers();
    const socket = createTestSocket();

    renderWithRouter(<RecentDetections {...generateProps({ socket })} />);

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/1660238773302`,
      detection: generateDetection({
        visibleStreamIds: new Set(),
      }),
    });

    jest.runAllTimers();

    expect(playSound).toHaveBeenCalledTimes(1);
  });

  it('should not play sound for fake detections', () => {
    jest.useFakeTimers();
    const socket = createTestSocket();

    localStorage.setItem(SOUND_ENABLED_KEY, 'true');

    renderWithRouter(<RecentDetections {...generateProps({ socket })} />);

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/1660238773302`,
      detection: generateDetection({
        isFakeDetection: true,
        imagePredictions: [],
      }),
    });

    jest.runAllTimers();

    expect(playSound).toHaveBeenCalledTimes(0);
  });

  it('lists a sound override for each label monitored on the selected streams', async () => {
    jest.useFakeTimers();
    const user = userEvent.setup({
      pointerEventsCheck: 0,
      advanceTimers: jest.advanceTimersByTime,
    });

    const { getByTestId, getAllByText } = renderWithRouter(
      <RecentDetections
        {...generateProps({ visibleStreamIds: new Set([stream._id]) })}
      />
    );

    await user.click(getByTestId('sound-select-dropdown'));

    expect(getAllByText('Select a Sound')).toHaveLength(2);
  });

  it('should properly override notification alert sounds', async () => {
    jest.useFakeTimers();
    const socket = createTestSocket();
    const user = userEvent.setup({
      pointerEventsCheck: 0,
      advanceTimers: jest.advanceTimersByTime,
    });

    localStorage.setItem(SOUND_ENABLED_KEY, 'true');

    const { getByTestId, getAllByText, getByText } = renderWithRouter(
      <RecentDetections {...generateProps({ socket })} />
    );

    const dropdownArrow = getByTestId('sound-select-dropdown');
    expect(dropdownArrow).toBeInTheDocument();

    await user.click(dropdownArrow);

    const dogSoundPicker = getAllByText('Select a Sound')[1];
    expect(dogSoundPicker).toBeInTheDocument();

    await user.click(dogSoundPicker);
    const brightRiseText = getByText('Bright Rise');
    expect(brightRiseText).toBeInTheDocument();
    await user.click(brightRiseText);

    socket.emit(SOCKET_EVENTS.NEW_NOTIFICATION, {
      message: `new detection while monitoring stream`,
      topic: `streams`,
      link: `/streams/${stream._id}/detection/${timestamp}`,
      detection: generateDetection(),
    });

    jest.runAllTimers();

    expect(playSound).toHaveBeenCalledTimes(1);
    expect(playSound).toHaveBeenCalledWith('/sounds/bright-rise.mp3');
  });

  it('should toggle display of labels when the detection eye is pressed', async () => {
    global.Image = MockImageConstructor;

    const { getByText, queryByText, getByTestId, getAllByTestId } =
      renderWithRouter(<RecentDetections {...generateProps()} />);

    // Click into a single detection
    fireEvent.click(getAllByTestId('grid-image-container')[0]);

    await waitFor(() => expect(getByText('dog')).toBeInTheDocument());

    fireEvent.click(getByTestId('detail-overlay-eye-btn'));

    await waitFor(() => expect(queryByText('dog')).not.toBeInTheDocument());
  });

  it('opens a detection showing its boxes even after the grid hid all overlays', async () => {
    global.Image = MockImageConstructor;

    const { getByText, queryByText, getByTestId, getAllByTestId } =
      renderWithRouter(<RecentDetections {...generateProps()} />);

    // Hide all overlays from the grid "bug" toggle. The grid eye shares its
    // test id with the sidebar/feedback toggles, so pick it by icon; it is the
    // only eye before a detection is opened.
    const gridEye = getAllByTestId('toggle-label-visibility-btn').filter((b) =>
      b.querySelector('[aria-label="eye"], [aria-label="eye-invisible"]')
    )[0];
    fireEvent.click(gridEye);

    // Open a detection - it must show its own boxes regardless of the grid state.
    fireEvent.click(getAllByTestId('grid-image-container')[0]);
    await waitFor(() => expect(getByText('dog')).toBeInTheDocument());

    // The detection eye hides only this detection.
    fireEvent.click(getByTestId('detail-overlay-eye-btn'));
    await waitFor(() => expect(queryByText('dog')).not.toBeInTheDocument());
  });

  describe('focus area', () => {
    const monitoringWithFocus = {
      ...monitoring,
      region: {
        focusAreas: [
          {
            _id: 'focus-area-1',
            start: baseDate - 1000,
            end: null,
            coords: [
              JSON.stringify(['0.2,0.3', '0.8,0.3', '0.8,0.7', '0.2,0.7']),
            ],
            negativeCoords: [],
          },
        ],
      },
    };

    // The overlay sizes itself from the image's layout dimensions, which jsdom
    // does not compute; provide them so the overlay renders.
    const sizeDetectionImage = (container: HTMLElement): void => {
      const img = container.querySelector(
        '.detection-image'
      ) as HTMLImageElement;
      Object.defineProperty(img, 'offsetWidth', {
        value: 120,
        configurable: true,
      });
      Object.defineProperty(img, 'offsetHeight', {
        value: 120,
        configurable: true,
      });
    };

    it('toggles the focus area overlay when the detection has an active focus area', async () => {
      global.Image = MockImageConstructor;

      const detection = generateDetection({
        _id: 'det-focus',
        feedTask: monitoringWithFocus,
      });

      const { container, getByText, getAllByTestId } = renderWithRouter(
        <RecentDetections {...generateProps({ detectionsList: [detection] })} />
      );

      // Open the detection lightbox from the grid.
      fireEvent.click(getAllByTestId('grid-image-container')[0]);
      await waitFor(() => expect(getByText('dog')).toBeInTheDocument());

      const toggle = container.querySelector('.focus-area-toggle-button');
      expect(toggle).not.toBeNull();
      sizeDetectionImage(container);

      // Click to show, click again to hide.
      fireEvent.click(toggle as Element);
      expect(
        container.querySelector('svg.stream-region-selector')
      ).not.toBeNull();
      expect(
        container.querySelector('.focus-area-toggle-button.selected')
      ).not.toBeNull();

      fireEvent.click(
        container.querySelector('.focus-area-toggle-button') as Element
      );
      expect(container.querySelector('svg.stream-region-selector')).toBeNull();
      expect(
        container.querySelector('.focus-area-toggle-button.selected')
      ).toBeNull();
    });

    it('clears a shown focus area when navigating to another detection', async () => {
      global.Image = MockImageConstructor;

      const detections = [
        generateDetection({
          _id: 'det-focus-1',
          feedTask: monitoringWithFocus,
        }),
        generateDetection({
          _id: 'det-focus-2',
          feedTask: monitoringWithFocus,
          screenshotUrl: 'https://example.com/screenshot2.jpg',
        }),
      ];

      const { container, getByText, getAllByTestId } = renderWithRouter(
        <RecentDetections {...generateProps({ detectionsList: detections })} />
      );

      fireEvent.click(getAllByTestId('grid-image-container')[0]);
      await waitFor(() => expect(getByText('dog')).toBeInTheDocument());
      sizeDetectionImage(container);

      fireEvent.click(
        container.querySelector('.focus-area-toggle-button') as Element
      );
      expect(
        container.querySelector('svg.stream-region-selector')
      ).not.toBeNull();

      fireEvent.click(
        container.querySelector('.DetectionView-next') as Element
      );

      // The next detection also has an active focus area, so the overlay being
      // gone proves the toggle state was cleared rather than never applicable.
      await waitFor(() =>
        expect(container.querySelector('svg.stream-region-selector')).toBeNull()
      );
      expect(
        container.querySelector('.focus-area-toggle-button.selected')
      ).toBeNull();
    });
  });

  it('revealing a sidebar label turns the hidden detail overlay back on', async () => {
    global.Image = MockImageConstructor;

    const { container, getByText, getByTestId, getAllByTestId, queryByTestId } =
      renderWithRouter(<RecentDetections {...generateProps()} />);

    // Open a detection and its label sidebar.
    fireEvent.click(getAllByTestId('grid-image-container')[0]);
    await waitFor(() => expect(getByText('dog')).toBeInTheDocument());

    const sidebarToggle = container.querySelector(
      '.prediction-sidebar-button-container button'
    );
    if (!sidebarToggle) throw new Error('Expected sidebar toggle button');
    fireEvent.click(sidebarToggle);
    await waitFor(() =>
      expect(queryByTestId('prediction-sidebar')).toBeInTheDocument()
    );

    // Master-eye hide drops the overlay ('dog' remains only as sidebar text).
    fireEvent.click(getByTestId('detail-overlay-eye-btn'));
    await waitFor(() => expect(screen.getAllByText('dog')).toHaveLength(1));

    // Revealing the label's row must turn the overlay back on, else the
    // reveal has no visible effect.
    fireEvent.click(
      getByTestId(`prediction-label-visibility-${detector._id}:dog`)
    );
    await waitFor(() => expect(screen.getAllByText('dog')).toHaveLength(2));
  });

  it('should render no detection message', () => {
    const { getByTestId } = renderWithRouter(
      <RecentDetections {...generateProps({ detectionsList: [] })} />
    );

    const noDetectionMsgDiv = getByTestId('no-detections-msg');
    expect(noDetectionMsgDiv).toBeInTheDocument();
  });

  it('should set a timeout to refresh the page when refreshseconds is specified in the URL query', async () => {
    global.Image = MockImageConstructor;

    jest
      .mocked(getCurrentUrl)
      .mockImplementation(() => 'https://test.matroid.com?refreshseconds=10');
    jest.spyOn(global, 'setTimeout');

    renderWithRouter(<RecentDetections {...generateProps()} />);

    expect(setTimeout).toHaveBeenCalledWith(expect.any(Function), 10 * 1000);
  });

  it('should respect the fullscreen URL query parameter', async () => {
    global.Image = MockImageConstructor;

    jest
      .mocked(getCurrentUrl)
      .mockImplementation(() => 'https://test.matroid.com?fullscreen=true');

    const { findByTestId } = renderWithRouter(
      <RecentDetections {...generateProps()} />
    );

    const expandedContent = await findByTestId('detection-content-expanded');

    expect(expandedContent).toBeTruthy();
  });

  it('should correctly render tracker results in grid', () => {
    const detector = {
      _id: 'abc',
      humanName: 'Cat vs. Dog',
      detectorType: DETECTOR_TYPES.TRACKER,
      outputToHumanLabel: ['cat', 'dog'],
      outputToClasses: [0, 1],
    };

    const { container } = renderWithRouter(
      <RecentDetections
        {...generateProps({
          defaultMonitoringDetector: detector._id,
          detectors: {
            [detector._id]: detector,
          } as unknown as Props['detectors'],
        })}
      />
    );

    expect(container).toMatchSnapshot();
  });

  it('should correctly render tracker results when selecting one specific detection', async () => {
    global.Image = MockImageConstructor;

    const detector = {
      _id: 'abc',
      humanName: 'Tracker Detector',
      detectorType: DETECTOR_TYPES.TRACKER,
      outputToHumanLabel: ['cat', 'dog'],
    };

    const { container, getByText, getAllByTestId } = renderWithRouter(
      <RecentDetections
        {...generateProps({
          defaultMonitoringDetector: detector._id,
          detectors: {
            [detector._id]: detector,
          } as unknown as Props['detectors'],
          detectionsList: [
            generateDetection({
              _id: 'det-1',
              imagePredictions: [
                {
                  network: detector._id,
                  boundingBox: {
                    top: 0.1,
                    left: 0.1,
                    height: 0.1,
                    width: 0.1,
                  },
                  predictions: [
                    {
                      label: 'dog',
                      score: 0.99,
                    },
                  ],
                  trackId: '735ba86135ebc4f6',
                },
              ],
            }),
            generateDetection({
              _id: 'det-2',
              imagePredictions: [
                {
                  network: detector._id,
                  boundingBox: {
                    top: 0.3,
                    left: 0.5,
                    height: 0.1,
                    width: 0.1,
                  },
                  predictions: [
                    {
                      label: 'dog',
                      score: 0.99,
                    },
                  ],
                  trackId: '735ba86135eag62d',
                },
              ],
            }),
          ],
        })}
      />
    );

    // Click into a single detection
    const gridImage = getAllByTestId('grid-image-container')[0];

    fireEvent.click(gridImage);
    await waitFor(() => expect(getByText('dog')).toBeInTheDocument());
    expect(screen.queryByText('bc4f6')).toBeNull();

    // Use hotkey to toggle on trackId
    fireEvent.keyDown(container, { key: 't' });
    await waitFor(() => expect(getByText('bc4f6')).toBeInTheDocument());
    expect(screen.queryByText('dog')).toBeNull();

    // Use hotkey to toggle off trackId
    fireEvent.keyDown(container, { key: 't' });
    await waitFor(() => expect(getByText('dog')).toBeInTheDocument());
    expect(screen.queryByText('bc4f6')).toBeNull();
  });
  it('should update once feedback has been added via a socket notification', () => {
    jest.useFakeTimers();
    const socket = createTestSocket();

    renderWithRouter(<RecentDetections {...generateProps({ socket })} />);

    socket.emit(SOCKET_EVENTS.FEEDBACK_UPDATE, {
      detection: {
        detectedAt: baseDate,
      },
    });

    expect(getNewDetection).toHaveBeenCalledTimes(1);
  });

  it('should toggle image size between large and small', () => {
    const { container } = renderWithRouter(
      <RecentDetections {...generateProps()} />
    );

    // Find the image size toggle buttons by their specific classes
    const imageSizeButtons = container.querySelector('.image-size-buttons');
    expect(imageSizeButtons).toBeInTheDocument();
    if (!imageSizeButtons) {
      throw new Error('Expected .image-size-buttons');
    }

    const largeImageButton = imageSizeButtons.querySelector(
      '.icon-container:not(.selected)'
    );
    const smallImageButton = imageSizeButtons.querySelector(
      '.icon-container.selected'
    );

    expect(largeImageButton).toBeInTheDocument();
    expect(smallImageButton).toBeInTheDocument();
    if (!largeImageButton || !smallImageButton) {
      throw new Error('Expected image size toggle buttons');
    }

    // Click large image button to toggle
    fireEvent.click(largeImageButton);

    // Check that the selection has changed
    expect(largeImageButton).toHaveClass('selected');
    expect(smallImageButton).not.toHaveClass('selected');
  });

  it('should have tooltips on image size toggle buttons', () => {
    const { container } = renderWithRouter(
      <RecentDetections {...generateProps()} />
    );

    // Find the image size toggle buttons by their specific classes
    const imageSizeButtons = container.querySelector('.image-size-buttons');
    expect(imageSizeButtons).toBeInTheDocument();
    if (!imageSizeButtons) {
      throw new Error('Expected .image-size-buttons');
    }

    const largeImageButton = imageSizeButtons.querySelector(
      '.icon-container:not(.selected)'
    );
    const smallImageButton = imageSizeButtons.querySelector(
      '.icon-container.selected'
    );

    expect(largeImageButton).toHaveAttribute(
      'title',
      'Large Images - Show fewer images per row with larger size'
    );
    expect(smallImageButton).toHaveAttribute(
      'title',
      'Small Images - Show more images per row with smaller size'
    );
  });

  it('should handle grid display with different image sizes', () => {
    const props = generateProps();
    const { rerender } = renderWithRouter(<RecentDetections {...props} />);

    // Test with large images
    rerender(<RecentDetections {...props} />);
    expect(
      screen.getByTestId('detection-content-expanded')
    ).toBeInTheDocument();

    // Test with small images
    rerender(<RecentDetections {...props} />);
    expect(
      screen.getByTestId('detection-content-expanded')
    ).toBeInTheDocument();
  });

  it('expands a persisted all-streams selection on initial mount', () => {
    // Mirrors a fresh load: allStreamsChecked is already true and
    // monitoringStreams is already populated, so there is no prop transition to
    // trigger reconciliation -- it must run on mount and expand the empty
    // selection to every stream so the UI reflects it.
    const setVisibleStreamIds = jest.fn();
    const onFilterUpdate = jest.fn();
    const props = generateProps({
      allStreamsChecked: true,
      monitoringStreams: [stream, stream2],
      visibleStreamIds: new Set(),
      setVisibleStreamIds,
      onFilterUpdate,
    });

    renderWithRouter(<RecentDetections {...props} />);

    expect(setVisibleStreamIds).toHaveBeenCalledWith(
      new Set([stream._id, stream2._id])
    );
    expect(onFilterUpdate).toHaveBeenCalledWith({
      allStreamsChecked: true,
      visibleStreamIds: [stream._id, stream2._id],
    });
  });

  it('does not re-expand when all streams are already selected', () => {
    // Idempotent: if visibleStreamIds already matches monitoringStreams, mount
    // reconciliation must not fire (avoids redundant writes / update loops).
    const setVisibleStreamIds = jest.fn();
    const onFilterUpdate = jest.fn();
    const props = generateProps({
      allStreamsChecked: true,
      monitoringStreams: [stream, stream2],
      visibleStreamIds: new Set([stream._id, stream2._id]),
      setVisibleStreamIds,
      onFilterUpdate,
    });

    renderWithRouter(<RecentDetections {...props} />);

    expect(setVisibleStreamIds).not.toHaveBeenCalled();
    expect(onFilterUpdate).not.toHaveBeenCalled();
  });

  // Any write persists the filters, and an unsaved entry is what keeps a device
  // following the user's server-side default streams.
  it('does not write the stream selection back on mount', () => {
    const setVisibleStreamIds = jest.fn();
    const props = generateProps({
      allStreamsChecked: false,
      setVisibleStreamIds,
    });

    renderWithRouter(<RecentDetections {...props} />);

    expect(setVisibleStreamIds).not.toHaveBeenCalled();
  });

  it('should select all streams when all streams are checked', () => {
    const setVisibleStreamIds = jest.fn();
    const onFilterUpdate = jest.fn();
    const stream3 = { _id: '125', name: 'Third stream', url: 'url' };
    // 'stale-stream' is a persisted selection no longer among monitoringStreams.
    // While all streams are checked, reconciliation must match the current
    // monitoring streams exactly so the selection stays fully checked.
    const props = generateProps({
      allStreamsChecked: true,
      monitoringStreams: [stream, stream2],
      visibleStreamIds: new Set([stream._id, stream2._id, 'stale-stream']),
      setVisibleStreamIds,
      onFilterUpdate,
    });

    const { rerender } = renderWithRouter(<RecentDetections {...props} />);

    // A new monitoring becoming ready changes monitoringStreams and triggers
    // reconciliation while all-checked.
    rerender(
      <RecentDetections
        {...props}
        monitoringStreams={
          [
            stream,
            stream2,
            stream3,
          ] as unknown as typeof props.monitoringStreams
        }
      />
    );

    expect(setVisibleStreamIds).toHaveBeenLastCalledWith(
      new Set([stream._id, stream2._id, stream3._id])
    );
    expect(onFilterUpdate).toHaveBeenLastCalledWith({
      allStreamsChecked: true,
      visibleStreamIds: [stream._id, stream2._id, stream3._id],
    });
  });

  it('should handle grid display performance optimizations', () => {
    // Mock performance API
    global.performance = {
      ...global.performance,
      measure: jest.fn(),
    } as unknown as Performance;

    const props = generateProps();
    renderWithRouter(<RecentDetections {...props} />);

    // Should not throw errors with performance optimizations
    expect(
      screen.getByTestId('detection-content-expanded')
    ).toBeInTheDocument();
  });

  it('should handle grid display with many detections', () => {
    const manyDetections = Array.from({ length: 50 }, (_, i) =>
      generateDetection({ _id: `det-${i}` })
    );

    const props = generateProps({ detectionsList: manyDetections });
    renderWithRouter(<RecentDetections {...props} />);

    // Should handle large number of detections without performance issues
    expect(
      screen.getByTestId('detection-content-expanded')
    ).toBeInTheDocument();
  });

  it('should handle grid display with different stream aspect ratios', () => {
    const streamWithAspectRatio = {
      ...stream,
      aspectRatio: 1.5,
    } as unknown as Stream;

    const props = generateProps({
      monitoringStreams: [streamWithAspectRatio],
    });
    renderWithRouter(<RecentDetections {...props} />);

    expect(
      screen.getByTestId('detection-content-expanded')
    ).toBeInTheDocument();
  });

  it('should handle grid display resize events', () => {
    const props = generateProps();
    const { rerender } = renderWithRouter(<RecentDetections {...props} />);

    // Simulate window resize
    rerender(<RecentDetections {...props} pageWidth={800} />);

    expect(
      screen.getByTestId('detection-content-expanded')
    ).toBeInTheDocument();
  });

  it('should handle grid display performance optimizations', () => {
    // Mock performance API
    global.performance = {
      ...global.performance,
      measure: jest.fn(),
    } as unknown as Performance;

    const props = generateProps();
    renderWithRouter(<RecentDetections {...props} />);

    // Should not throw errors with performance optimizations
    expect(
      screen.getByTestId('detection-content-expanded')
    ).toBeInTheDocument();
  });

  it('should handle grid display with cached DOM queries', async () => {
    const props = generateProps();
    const { rerender } = renderWithRouter(<RecentDetections {...props} />);

    // Change props multiple times to test caching
    rerender(<RecentDetections {...props} pageWidth={1000} />);
    rerender(<RecentDetections {...props} pageWidth={800} />);
    rerender(<RecentDetections {...props} pageWidth={1200} />);

    // Should render the detection grid
    expect(
      screen.getByTestId('detection-content-expanded')
    ).toBeInTheDocument();
  });

  it('should handle grid display with different stream aspect ratios', () => {
    const streamWithAspectRatio = {
      ...stream,
      aspectRatio: 1.5,
    } as unknown as Stream;

    const props = generateProps({
      monitoringStreams: [streamWithAspectRatio],
    });
    renderWithRouter(<RecentDetections {...props} />);

    expect(
      screen.getByTestId('detection-content-expanded')
    ).toBeInTheDocument();
  });

  it('should handle grid display with missing aspect ratios', () => {
    const streamWithoutAspectRatio = {
      ...stream,
      aspectRatio: null,
    } as unknown as Stream;

    const props = generateProps({
      monitoringStreams: [streamWithoutAspectRatio],
      detectionsList: [], // Empty detections
      visibleStreamIds: new Set([streamWithoutAspectRatio._id]), // Include the stream
      pageWidth: 1200, // Ensure pageWidth is set
    });
    renderWithRouter(<RecentDetections {...props} />);

    // With detections but no visible streams (due to missing aspect ratios), should show no detections
    expect(screen.getByTestId('no-detections-msg')).toBeInTheDocument();
  });

  it('should handle grid display with empty monitoring streams', () => {
    const props = generateProps({
      monitoringStreams: [], // Empty monitoring streams
      detectionsList: [], // Empty detections
      visibleStreamIds: new Set(), // Empty visible streams
      hasMonitorings: true, // Keep hasMonitorings true to render the grid
      pageWidth: 1200, // Ensure pageWidth is set so shouldRender is true
    });
    renderWithRouter(<RecentDetections {...props} />);

    // With empty monitoring streams and empty visible streams, the component should still render
    // the detection grid structure, but it might not show the "no detections" message
    expect(
      screen.getByTestId('detection-content-expanded')
    ).toBeInTheDocument();
  });

  it('should handle grid display with large number of detections', () => {
    const manyDetections = Array.from({ length: 50 }, (_, i) =>
      generateDetection({ _id: `det-${i}` })
    );

    const props = generateProps({ detectionsList: manyDetections });
    renderWithRouter(<RecentDetections {...props} />);

    // Should handle large number of detections without performance issues
    expect(
      screen.getByTestId('detection-content-expanded')
    ).toBeInTheDocument();
  });

  it('should handle grid display with zero page width', () => {
    const props = generateProps({ pageWidth: 0 });
    const { container } = renderWithRouter(<RecentDetections {...props} />);

    // Should not render grid when page width is 0
    expect(container.firstChild).toBeInTheDocument();
  });

  it('should handle grid display with different image width thresholds', async () => {
    const props = generateProps();
    const { rerender } = renderWithRouter(<RecentDetections {...props} />);

    // Test with different image width thresholds
    rerender(<RecentDetections {...props} pageWidth={1000} />);
    rerender(<RecentDetections {...props} pageWidth={800} />);
    rerender(<RecentDetections {...props} pageWidth={1200} />);

    await waitFor(() => {
      expect(
        screen.getByTestId('detection-content-expanded')
      ).toBeInTheDocument();
    });
  });

  it('should render StateBox content above DetectionGridDisplayImage when opened', async () => {
    global.Image = MockImageConstructor;

    // Create a detection with stateInfo to trigger StateBox rendering
    const detectionWithStateInfo = generateDetection({
      _id: 'det-with-state',
      customResponse: {
        stateInfo: [
          { name: 'temperature', value: '72°F' },
          { name: 'humidity', value: '45%' },
        ],
      },
    });

    const props = generateProps({
      detectionsList: [detectionWithStateInfo],
    });

    const { getByTestId } = renderWithRouter(<RecentDetections {...props} />);

    // Wait for the image to load and StateBox to appear
    await waitFor(() => {
      expect(getByTestId('state-box-button')).toBeInTheDocument();
    });

    // Click to open the StateBox
    const stateBoxButton = getByTestId('state-box-button');
    fireEvent.click(stateBoxButton);

    // Wait for the StateBox content to appear
    await waitFor(() => {
      expect(getByTestId('state-box-content')).toBeInTheDocument();
    });

    // Get the StateBox parent container (which has the z-index)
    const stateBoxParent = stateBoxButton.parentElement;
    expect(stateBoxParent).toBeInstanceOf(HTMLElement);

    // Check that StateBox parent has higher z-index than the image container
    const stateBoxParentStyles = window.getComputedStyle(
      stateBoxParent as HTMLElement
    );

    // StateBox parent should have z-index of 10001 (from StateBox component styles)
    // eslint-disable-next-line no-magic-numbers
    expect(parseInt(stateBoxParentStyles.zIndex)).toBe(10001);

    // Verify the StateBox is positioned absolutely
    expect(stateBoxParentStyles.position).toBe('absolute');

    // Verify the StateBox content is visible and contains the expected data
    const stateBoxContent = getByTestId('state-box-content');
    expect(stateBoxContent).toBeInTheDocument();
    expect(stateBoxContent).toHaveTextContent('temperature');
    expect(stateBoxContent).toHaveTextContent('72°F');
  });

  describe('prediction sidebar', () => {
    beforeEach(() => {
      window.history.replaceState(
        window.history.state,
        '',
        window.location.pathname
      );
    });

    const buildBboxPrediction = (
      bboxId: string,
      label: string,
      labelIndex: number
    ) => ({
      _id: bboxId,
      network: detector._id,
      boundingBox: { top: 0.1, left: 0.1, height: 0.1, width: 0.1 },
      predictions: [{ label, score: 0.9, labelIndex }],
    });

    it('still shows the sidebar button when there is only one bbox so per-bbox toggles + download remain reachable', async () => {
      global.Image = MockImageConstructor;
      const det = generateDetection({
        _id: 'single-bbox-det',
        imagePredictions: [buildBboxPrediction('b1', 'dog', 1)],
      });
      const props = generateProps({ detectionsList: [det] });
      const { container, getAllByTestId } = renderWithRouter(
        <RecentDetections {...props} />
      );

      fireEvent.click(getAllByTestId('grid-image-container')[0]);

      await waitFor(() =>
        expect(
          container.querySelector('.label-visibility-button-container')
        ).toBeInTheDocument()
      );
      expect(
        container.querySelector('.prediction-sidebar-button-container')
      ).toBeInTheDocument();
    });

    it('shows the sidebar button and opens the sidebar when there are multiple bboxes', async () => {
      global.Image = MockImageConstructor;
      const det = generateDetection({
        _id: 'multi-bbox-det',
        imagePredictions: [
          buildBboxPrediction('b1', 'dog', 1),
          buildBboxPrediction('b2', 'cat', 2),
        ],
      });
      const props = generateProps({ detectionsList: [det] });
      const { container, getAllByTestId, queryByTestId } = renderWithRouter(
        <RecentDetections {...props} />
      );

      fireEvent.click(getAllByTestId('grid-image-container')[0]);

      const sidebarToggle = await waitFor(() => {
        const btn = container.querySelector(
          '.prediction-sidebar-button-container button'
        );
        if (!btn) throw new Error('Expected sidebar toggle button');

        return btn;
      });

      // Sidebar starts closed
      expect(queryByTestId('prediction-sidebar')).not.toBeInTheDocument();

      fireEvent.click(sidebarToggle);

      await waitFor(() =>
        expect(queryByTestId('prediction-sidebar')).toBeInTheDocument()
      );
    });

    it('clears prediction sidebar state when the lightbox is closed', async () => {
      global.Image = MockImageConstructor;
      const det = generateDetection({
        _id: 'closer-det',
        imagePredictions: [
          buildBboxPrediction('b1', 'dog', 1),
          buildBboxPrediction('b2', 'cat', 2),
        ],
      });
      const props = generateProps({ detectionsList: [det] });
      const { container, getAllByTestId, queryByTestId } = renderWithRouter(
        <RecentDetections {...props} />
      );

      fireEvent.click(getAllByTestId('grid-image-container')[0]);

      const sidebarToggle = await waitFor(() => {
        const btn = container.querySelector(
          '.prediction-sidebar-button-container button'
        );
        if (!btn) throw new Error('Expected sidebar toggle button');

        return btn;
      });
      fireEvent.click(sidebarToggle);

      await waitFor(() =>
        expect(queryByTestId('prediction-sidebar')).toBeInTheDocument()
      );

      // Close the lightbox; sidebar state should reset
      const closeBtn = container.querySelector('.close-btn.grid-btn');
      expect(closeBtn).toBeInTheDocument();
      fireEvent.click(closeBtn as Element);

      await waitFor(() =>
        expect(queryByTestId('prediction-sidebar')).not.toBeInTheDocument()
      );
    });
  });

  describe('feedback editing', () => {
    // Feedback is gated on ABAC + a private monitoring, so the editor only
    // mounts with an ability that grants Detection::AddFeedback.
    const allowAllAbility = {
      can: () => true,
      rules: [],
    } as unknown as AppAbility;

    const renderWithFeedbackProviders = (props: Props) => {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      return renderWithRouter(
        <QueryClientProvider client={queryClient}>
          <AbilityContext.Provider value={allowAllAbility}>
            <RecentDetections {...props} />
          </AbilityContext.Provider>
        </QueryClientProvider>
      );
    };

    const openDetection = async () => {
      global.Image = MockImageConstructor;

      const detection = generateDetection({
        _id: 'feedback-det',
        feedTask: { ...monitoring, permissionLevel: 'private' },
      });
      const props = generateProps({
        detectionsList: [detection],
        testingOnlyDismountDetectionGridWithoutCurrentDetection: true,
      });

      const utils = renderWithFeedbackProviders(props);

      fireEvent.click(utils.getAllByTestId('grid-image-container')[0]);

      await waitFor(() =>
        expect(
          utils.container.querySelector('.detection-classification')
        ).toBeInTheDocument()
      );

      return utils;
    };

    const openFeedbackEditor = async () => {
      const utils = await openDetection();

      // 'f' is the give-feedback hotkey handled on window by the dashboard.
      fireEvent.keyDown(window, { key: 'f' });

      const toolbar = await waitFor(() => utils.getByTestId('studio-toolbar'));

      return { ...utils, toolbar };
    };

    it('keeps the feedback toolbar inside the detection card', async () => {
      const { toolbar } = await openFeedbackEditor();

      // _dashboard.scss anchors the toolbar inside `.detection-classification`,
      // but any inline offset beats that rule and hangs it off the card's edge.
      const inlineLeft = parseFloat(toolbar.style.left || '0');
      expect(inlineLeft).toBeGreaterThanOrEqual(0);
    });

    it('ignores the feedback hotkey while a modal is open above the view', async () => {
      const { queryByTestId } = await openDetection();
      // Rendered through RTL so cleanup removes it even if an assertion fails.
      const { getByTestId } = render(
        <div className="ant-modal-wrap" data-testid="modal" />
      );

      // antd focuses the modal wrap on open, not the first input.
      fireEvent.keyDown(getByTestId('modal'), { key: 'f' });

      await act(async () => {});
      expect(queryByTestId('studio-toolbar')).toBeNull();
    });
  });

  it('should apply the metadata filter when the metadata filter button is clicked within a single image view', async () => {
    global.Image = MockImageConstructor;

    const value = 'longwinded_value_that_should_be_unique';

    const detectionWithStateInfo = generateDetection({
      _id: 'det-with-state',
      metadata: { example_key: value },
    });

    const props = generateProps({
      detectionsList: [detectionWithStateInfo],
      // When the user clicks into a specific detection, we keep the image grid mounted (just with display: none)
      // This really messes with our queries for the statebox (since we accidentally catch the ones from the hidden image grid)
      // Therefore we set this to true so we dismount the component when we have a specific detection
      testingOnlyDismountDetectionGridWithoutCurrentDetection: true,
    });

    const { getByTestId, getByText } = renderWithRouter(
      <RecentDetections {...props} />
    );

    const imageContainerTestId = 'grid-image-container';

    // click into the image from the grid level
    await waitFor(() => {
      expect(getByTestId(imageContainerTestId)).toBeInTheDocument();
    });
    const imageContainer = getByTestId(imageContainerTestId);
    fireEvent.click(imageContainer);

    await waitFor(() => {
      // This is a button that only renders after you click in
      expect(getByText('Live')).toBeInTheDocument();
    });

    await waitFor(() => {
      expect(getByTestId('state-box-button')).toBeInTheDocument();
    });

    // Click to open the StateBox
    const stateBoxButton = getByTestId('state-box-button');
    fireEvent.click(stateBoxButton);

    // Wait for the StateBox content to appear
    await waitFor(() => {
      expect(getByTestId('state-box-content')).toBeInTheDocument();
    });

    // get the filter button by test id
    const filterButtonTestId = 'metadata-filter-button';
    await waitFor(() => {
      expect(getByTestId(filterButtonTestId)).toBeInTheDocument();
    });

    const filterButton = getByTestId(filterButtonTestId);
    fireEvent.click(filterButton);

    await waitFor(() => {
      expect(
        getByText(`Applied filter: example_key = ${value}`)
      ).toBeInTheDocument();
    });
  });

  describe('clip download', () => {
    const ONE_DAY = 24 * 60 * 60 * 1000;

    // The button is triple-gated: ability, recording enabled, and detection
    // within the retention window. Grant all three.
    const allowAllAbility = {
      can: () => true,
    } as unknown as React.ContextType<typeof AbilityContext>;

    const recordingStream = {
      ...stream,
      createdAt: new Date(Date.now() - 30 * ONE_DAY),
      recording: { enabled: true, retentionDays: 7 },
    } as Stream;

    it('shows the download clip button and opens the modal for a recording-enabled stream', async () => {
      global.Image = MockImageConstructor;
      const det = generateDetection({
        _id: 'clip-det',
        detectedAt: Date.now() - 60 * 1000,
      });
      const props = generateProps({
        detectionsList: [det],
        monitoringStreams: [recordingStream, stream2],
      });
      const { getAllByTestId, findByTestId } = renderWithRouter(
        <AbilityContext.Provider value={allowAllAbility}>
          <RecentDetections {...props} />
        </AbilityContext.Provider>
      );

      fireEvent.click(getAllByTestId('grid-image-container')[0]);

      const clipButton = await findByTestId('download-detection-clip-button');
      fireEvent.click(clipButton);

      await waitFor(() =>
        expect(screen.getByText('Download recording clip')).toBeInTheDocument()
      );
    });

    it('ignores arrow-key detection navigation while the clip modal is open', async () => {
      global.Image = MockImageConstructor;
      const first = generateDetection({
        _id: 'clip-det-1',
        detectedAt: Date.now() - 60 * 1000,
      });
      const second = generateDetection({
        _id: 'clip-det-2',
        detectedAt: Date.now() - 30 * 1000,
        imagePredictions: [
          {
            network: detector._id,
            boundingBox: { top: 0.1, left: 0.1, height: 0.1, width: 0.1 },
            predictions: [{ label: 'cat', score: 0.99, labelIndex: 0 }],
          },
        ],
      });
      const props = generateProps({
        detectionsList: [first, second],
        monitoringStreams: [recordingStream, stream2],
      });
      const { container, getAllByTestId, findByTestId } = renderWithRouter(
        <AbilityContext.Provider value={allowAllAbility}>
          <RecentDetections {...props} />
        </AbilityContext.Provider>
      );

      fireEvent.click(getAllByTestId('grid-image-container')[0]);
      await waitFor(() => expect(screen.getByText('dog')).toBeInTheDocument());

      fireEvent.click(await findByTestId('download-detection-clip-button'));
      await waitFor(() =>
        expect(screen.getByText('Download recording clip')).toBeInTheDocument()
      );

      fireEvent.keyDown(container, { key: 'ArrowRight' });
      expect(screen.getByText('dog')).toBeInTheDocument();
      expect(screen.queryByText('cat')).toBeNull();

      // Closing the modal hands the keys back.
      fireEvent.click(screen.getByText('Cancel'));
      await waitFor(() =>
        expect(screen.queryByText('Download recording clip')).toBeNull()
      );
      fireEvent.keyDown(container, { key: 'ArrowRight' });
      await waitFor(() => expect(screen.getByText('cat')).toBeInTheDocument());
    });

    it('hides the download clip button when the stream has recording disabled', async () => {
      global.Image = MockImageConstructor;
      const det = generateDetection({
        _id: 'no-recording-det',
        detectedAt: Date.now() - 60 * 1000,
      });
      // Default fixture streams carry no recording config.
      const props = generateProps({ detectionsList: [det] });
      const { getAllByTestId, findByTestId, queryByTestId } = renderWithRouter(
        <AbilityContext.Provider value={allowAllAbility}>
          <RecentDetections {...props} />
        </AbilityContext.Provider>
      );

      fireEvent.click(getAllByTestId('grid-image-container')[0]);

      await findByTestId('download-detection-image-button');
      expect(
        queryByTestId('download-detection-clip-button')
      ).not.toBeInTheDocument();
    });
  });

  describe('detection view', () => {
    const detectedAt = (hoursAgo: number) =>
      new Date(timestamp - hoursAgo * 60 * 60 * 1000).toISOString();
    // Newest first, as the grid lists them.
    const viewDetections = () => [
      generateDetection({ _id: 'view-1', detectedAt: detectedAt(0) }),
      generateDetection({ _id: 'view-2', detectedAt: detectedAt(1) }),
    ];

    const openDetection = async (index: number) => {
      fireEvent.click(screen.getAllByTestId('grid-image-container')[index]);
      await waitFor(() =>
        expect(document.querySelector('.detection-timestamp')).not.toBeNull()
      );
    };
    const previousArrow = () =>
      document.querySelector('.DetectionView-previous');
    const nextArrow = () => document.querySelector('.DetectionView-next');
    const gridButtons = () => document.querySelectorAll('.grid-btn');
    const isExpanded = () =>
      document.querySelector('.detection-details.expanded') !== null;

    beforeEach(() => {
      global.Image = MockImageConstructor;
      // Earlier tests leave a fullscreen URL on this mock.
      (getCurrentUrl as jest.Mock).mockReturnValue('https://app.test/');
    });

    it('steps between detections with the arrows', async () => {
      renderWithRouter(
        <RecentDetections
          {...generateProps({ detectionsList: viewDetections() })}
        />
      );

      await openDetection(0);
      expect(previousArrow()).toBeNull();
      expect(nextArrow()).not.toBeNull();

      fireEvent.click(nextArrow()!);
      await waitFor(() => expect(previousArrow()).not.toBeNull());
      expect(nextArrow()).toBeNull();

      fireEvent.click(previousArrow()!);
      await waitFor(() => expect(previousArrow()).toBeNull());
    });

    it('offers snapshot, full screen and close controls', async () => {
      const detections = viewDetections();
      renderWithRouter(
        <RecentDetections {...generateProps({ detectionsList: detections })} />
      );
      await openDetection(0);
      expect(
        document.querySelector('.detection-stream-name')
      ).toHaveTextContent(stream.name);
      expect(gridButtons()).toHaveLength(3);

      fireEvent.click(document.querySelector('.streams-btn')!);
      expect(redirect).toHaveBeenCalledWith(
        `/streams/${stream._id}/detection/${Date.parse(
          detections[0].detectedAt
        )}`
      );

      expect(isExpanded()).toBe(false);
      fireEvent.click(document.querySelector('.fs-btn')!);
      expect(isExpanded()).toBe(true);

      fireEvent.click(document.querySelector('.close-btn')!);
      await waitFor(() =>
        expect(document.querySelector('.detection-timestamp')).toBeNull()
      );
    });

    it('starts kiosk users in full screen with only a close and logout control', async () => {
      renderWithRouter(
        <RecentDetections
          {...generateProps({
            detectionsList: viewDetections(),
            isKioskUser: true,
          })}
        />
      );

      await openDetection(0);

      expect(isExpanded()).toBe(true);
      expect(gridButtons()).toHaveLength(1);
      expect(document.querySelector('.streams-btn')).toBeNull();
      expect(document.querySelector('.fs-btn')).toBeNull();

      fireEvent.click(document.querySelector('.kiosk-logout-icon')!);
      await waitFor(() => expect(redirect).toHaveBeenCalledWith('/signout'));
    });

    it('switches from the snapshot to the recording player', async () => {
      // The toggle only shows while the stream still holds the recording.
      const recordedStream = {
        ...stream,
        createdAt: new Date(timestamp - 24 * 60 * 60 * 1000).toISOString(),
        recording: { enabled: true, retentionDays: 1_000_000 },
      } as unknown as Stream;
      renderWithRouter(
        <RecentDetections
          {...generateProps({
            detectionsList: viewDetections(),
            monitoringStreams: [recordedStream, stream2],
          })}
        />
      );
      await openDetection(0);
      expect(screen.queryByTestId('stream-viewer')).toBeNull();

      fireEvent.click(screen.getByText('Show recording'));

      expect(screen.getByTestId('stream-viewer')).toBeInTheDocument();
      expect(screen.getByText('Show snapshot')).toBeInTheDocument();
    });

    it('moves to the newest detection when Live is turned on', async () => {
      const ref = React.createRef<RecentDetections>();
      renderWithRouter(
        <RecentDetections
          {...generateProps({
            detectionsList: viewDetections(),
            onLiveModeChange: jest.fn(),
          })}
          ref={ref}
        />
      );
      await openDetection(1);
      expect(ref.current!.state.currentDetection!._id).toBe('view-2');

      fireEvent.click(screen.getByText('Live'));

      await waitFor(() =>
        expect(ref.current!.state.currentDetection!._id).toBe('view-1')
      );
    });

    it('waits for the live refresh interval before showing a newer detection', async () => {
      jest.useFakeTimers();
      try {
        const ref = React.createRef<RecentDetections>();
        const detections = viewDetections();
        const props = generateProps({
          detectionsList: detections,
          onLiveModeChange: jest.fn(),
        });
        const { rerender } = renderWithRouter(
          <RecentDetections {...props} ref={ref} />
        );
        await openDetection(0);
        fireEvent.click(screen.getByText('Live'));
        act(() => ref.current!.updateLiveInterval(10));

        const newer = generateDetection({
          _id: 'view-0',
          detectedAt: new Date(timestamp + 60 * 1000).toISOString(),
        });
        rerender(
          <RecentDetections
            {...props}
            detectionsList={[newer, ...detections]}
            ref={ref}
          />
        );
        expect(ref.current!.state.currentDetection!._id).toBe('view-1');

        act(() => {
          jest.advanceTimersByTime(10 * 1000);
        });

        expect(ref.current!.state.currentDetection!._id).toBe('view-0');
      } finally {
        jest.useRealTimers();
      }
    });

    it('searches for similar detections by the largest bounding box', async () => {
      const twoBoxes = generateDetection({
        _id: 'two-boxes',
        detectedAt: detectedAt(0),
        imagePredictions: [
          {
            network: detector._id,
            boundingBox: { top: 0.1, left: 0.1, height: 0.1, width: 0.1 },
            predictions: [{ label: 'dog', score: 0.99, labelIndex: 1 }],
          },
          {
            network: detector._id,
            boundingBox: { top: 0.1, left: 0.1, height: 0.5, width: 0.5 },
            predictions: [{ label: 'cat', score: 0.98, labelIndex: 0 }],
          },
        ],
      });
      renderWithRouter(
        <RecentDetections {...generateProps({ detectionsList: [twoBoxes] })} />
      );
      await openDetection(0);

      fireEvent.click(screen.getByText('Find similar detections'));

      await waitFor(() =>
        expect(getCollectionDetectionUrl).toHaveBeenCalledWith({
          detectionId: 'two-boxes',
          bboxIdx: 1,
        })
      );
      await waitFor(() => expect(redirect).toHaveBeenCalledWith('/similar'));
    });

    it('searches for similar detections without a box when none is present', async () => {
      const noBox = generateDetection({
        _id: 'no-box',
        detectedAt: detectedAt(0),
        imagePredictions: [
          {
            network: detector._id,
            predictions: [{ label: 'dog', score: 0.99, labelIndex: 1 }],
          },
        ],
      });
      renderWithRouter(
        <RecentDetections {...generateProps({ detectionsList: [noBox] })} />
      );
      await openDetection(0);

      fireEvent.click(screen.getByText('Find similar detections'));

      await waitFor(() =>
        expect(getCollectionDetectionUrl).toHaveBeenCalledWith({
          detectionId: 'no-box',
        })
      );
    });
  });
});
