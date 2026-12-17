/* eslint-disable no-magic-numbers */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import NewStudioImportDetectionsLabelMapper, {
  NewStudioImportDetectionsLabelMapperProps,
} from '../import_monitorings/NewStudioImportDetectionsLabelMapper';
import type { MonitoringWithLabelNamesThresholdsAndDetectorType } from '@matroid/types/frontend_schemas';
import { LabelMapping } from '@matroid/types/type_utils';
import { DETECTOR_TYPES } from '@matroid/common/dist/shared_constants';

// Mock the NewStudioProvider
const mockDetector = {
  _id: 'detector-1',
  humanName: 'Test Detector',
  dataset: {
    _id: 'dataset-1',
    labels: [
      { _id: 'label-1', humanName: 'Person' },
      { _id: 'label-2', humanName: 'Car' },
      { _id: 'label-3', humanName: 'Dog' },
    ],
  },
};

const mockNewStudioContext = {
  detector: mockDetector,
  labels: mockDetector.dataset.labels,
};

jest.mock('../NewStudioProvider', () => ({
  useNewStudioContext: () => mockNewStudioContext,
}));

// Mock the hooks
jest.mock(
  '@matroid/matroid-web/src/legacy-components/frontend/hooks/useColorLabels',
  () => ({
    __esModule: true,
    default: () => ({
      detectorIdLabelColorsMap: {
        'detector-1': {
          Person: '#FF0000',
          Car: '#00FF00',
          Dog: '#0000FF',
        },
      },
    }),
  })
);

// Mock the helper functions
jest.mock(
  '@matroid/matroid-web/src/legacy-components/frontend/helpers',
  () => ({
    getDetectionThumbnailUrl: (detection: any) =>
      detection.imageUrl ||
      detection.thumbnailUrl ||
      detection.screenshotUrl ||
      detection.url ||
      detection.gridThumbnailUrl ||
      'https://example.com/default-thumbnail.jpg',
  })
);

jest.mock('@matroid/common/dist/client/frontend_utils', () => ({
  getMonitoredLabelsFromMonitoring: () => [
    'source-person',
    'source-car',
    'source-dog',
  ],
}));

// Mock the child components
jest.mock(
  '@matroid/matroid-web/src/legacy-components/frontend/views/streams/components/feed_tasks/DetectionGridDisplayImage',
  () => {
    return function MockDetectionGridDisplayImage({
      detection,
      url,
    }: {
      detection: any;
      url: string;
    }): JSX.Element {
      return (
        <div
          className="detection-grid-display"
          data-testid={`detection-image-${detection._id}`}
          style={{
            cursor: 'pointer',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            height: 'fit-content',
          }}
        >
          <div className="grid-image-preview" style={{ position: 'relative' }}>
            <img alt={`Detection ${detection._id}`} src={url} />
            <div data-testid={`detection-info-${detection._id}`}>
              {detection.detectedAt}
            </div>
          </div>
        </div>
      );
    };
  }
);

const mockMonitoring: MonitoringWithLabelNamesThresholdsAndDetectorType = {
  _id: 'monitoring-1' as any,
  name: 'Test Monitoring',
  isTrial: false,
  isDefaultIndex: false,
  abnormal: false,
  state: 'active',
  createdAt: new Date(),
  updatedAt: new Date(),
  createdBy: 'user-1' as any,
  updatedBy: 'user-1' as any,
  detection: {
    network: {
      _id: 'detector-1' as any,
      humanName: 'Test Detector',
      outputToHumanLabel: ['source-person', 'source-car', 'source-dog'],
      detectorType: DETECTOR_TYPES.DETECT,
    },
    lastDetectAt: new Date().toISOString(),
  },
  feed: 'stream-1' as any,
  dmca: false,
  recordingTasks: [],
  detectingTasks: [],
  runningCounts: { detecting: 0, recording: 0 },
  type: 'stream',
} as any;

const monitoringLabelsForTargetDetections = [
  'source-person',
  'source-car',
  'source-dog',
];

const unmappedLabels: LabelMapping = {
  'source-person': null,
  'source-car': null,
  'source-dog': null,
};

const defaultProps: NewStudioImportDetectionsLabelMapperProps = {
  numDetectionsToImport: 3,
  importDetectionsFromMonitoringError: null,
  importDetectionsFromMonitoringIsPending: false,
  monitoring: mockMonitoring,
  monitoringLabelsForTargetDetections,
  srcLabelNameToTargetLabelName: unmappedLabels,
  setSrcLabelNameToTargetLabelName: jest.fn(),
  importDetectionsFromMonitoringIsSuccess: false,
  detectorType: DETECTOR_TYPES.DETECT,
};

const MAPPING_TITLE = 'Active Label Mapping:';

const openLabelSelect = (sourceLabel: string): void => {
  const select = screen.getByTestId(`${sourceLabel}-mapping-input`);
  fireEvent.mouseDown(select.querySelector('.ant-select-content')!);
};

const findLabelOption = (label: string): Promise<HTMLElement> =>
  waitFor(() => {
    const option = document.querySelector<HTMLElement>(
      `.ant-select-item-option[title="${label}"]`
    );
    expect(option).not.toBeNull();

    return option!;
  });

describe('<NewStudioImportDetectionsLabelMapper />', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should render correctly with all props', () => {
    render(<NewStudioImportDetectionsLabelMapper {...defaultProps} />);

    expect(screen.getByText(MAPPING_TITLE)).toBeInTheDocument();
    expect(
      screen.getByText(
        /Map labels and annotations from the imported dataset into the current dataset./
      )
    ).toBeInTheDocument();
    for (const sourceLabel of monitoringLabelsForTargetDetections) {
      expect(screen.getByText(sourceLabel)).toBeInTheDocument();
    }
  });

  it('renders label options outside the mapper so the scrolling label list cannot clip them', async () => {
    const { container } = render(
      <NewStudioImportDetectionsLabelMapper {...defaultProps} />
    );

    openLabelSelect('source-person');
    const option = await findLabelOption('Person');

    const dropdown = option.closest('.ant-select-dropdown');
    expect(dropdown).not.toBeNull();
    expect(container.contains(dropdown)).toBe(false);
  });

  it('should display error message when importDetectionsFromMonitoringError is present', () => {
    const error = new Error('Import failed');
    render(
      <NewStudioImportDetectionsLabelMapper
        {...defaultProps}
        importDetectionsFromMonitoringError={error}
      />
    );

    expect(screen.getByText('Import Error')).toBeInTheDocument();
    expect(screen.getByText('Import failed')).toBeInTheDocument();
  });

  it('should display generic error message for non-Error objects', () => {
    render(
      <NewStudioImportDetectionsLabelMapper
        {...defaultProps}
        importDetectionsFromMonitoringError="Something went wrong"
      />
    );

    expect(screen.getByText('Import Error')).toBeInTheDocument();
    expect(
      screen.getByText(
        'An error occurred while importing detections from monitoring.'
      )
    ).toBeInTheDocument();
  });

  it('should call setSrcLabelNameToTargetLabelName when a target label is picked', async () => {
    const mockSetLabelMapping = jest.fn();
    render(
      <NewStudioImportDetectionsLabelMapper
        {...defaultProps}
        setSrcLabelNameToTargetLabelName={mockSetLabelMapping}
      />
    );

    openLabelSelect('source-person');
    fireEvent.click(await findLabelOption('Person'));

    expect(mockSetLabelMapping).toHaveBeenLastCalledWith({
      ...unmappedLabels,
      'source-person': 'Person',
    });
  });

  it('should handle zero detections to import', () => {
    render(
      <NewStudioImportDetectionsLabelMapper
        {...defaultProps}
        numDetectionsToImport={0}
      />
    );

    expect(screen.getByText(MAPPING_TITLE)).toBeInTheDocument();
  });

  it('should display correct number of detections in loading dialog', () => {
    render(
      <NewStudioImportDetectionsLabelMapper
        {...defaultProps}
        importDetectionsFromMonitoringIsPending={true}
        numDetectionsToImport={5}
      />
    );

    expect(
      screen.getByText(
        'Please wait while we import 5 detections from Test Monitoring...'
      )
    ).toBeInTheDocument();
  });

  it('should handle monitoring with different name in loading dialog', () => {
    const customMonitoring = {
      ...mockMonitoring,
      name: 'Custom Monitoring Name',
    };

    render(
      <NewStudioImportDetectionsLabelMapper
        {...defaultProps}
        importDetectionsFromMonitoringIsPending={true}
        monitoring={customMonitoring}
      />
    );

    expect(
      screen.getByText(
        'Please wait while we import 3 detections from Custom Monitoring Name...'
      )
    ).toBeInTheDocument();
  });

  it('should show the current target for each mapped label', () => {
    const complexLabelMapping = {
      'source-person': 'Person',
      'source-car': null,
      'source-dog': 'Dog',
      'source-cat': '',
    };

    render(
      <NewStudioImportDetectionsLabelMapper
        {...defaultProps}
        srcLabelNameToTargetLabelName={complexLabelMapping}
      />
    );

    expect(screen.getByTestId('source-person-mapping-input')).toHaveTextContent(
      'Person'
    );
    expect(screen.getByTestId('source-dog-mapping-input')).toHaveTextContent(
      'Dog'
    );
    expect(screen.getByTestId('source-cat-mapping-input')).toHaveTextContent(
      'none'
    );
    expect(screen.getByTestId('source-car-mapping-input')).toHaveTextContent(
      'Select new label'
    );
  });

  it('renders antd Alert when detector type cannot import annotations (not in compatibility map)', () => {
    render(
      <NewStudioImportDetectionsLabelMapper
        {...defaultProps}
        detectorType={DETECTOR_TYPES.GENERAL}
      />
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(
      screen.getByText(
        'This detector type can import detections from this monitoring, but it must exclude the annotations.'
      )
    ).toBeInTheDocument();
  });

  it('renders antd Alert when detector type is null', () => {
    render(
      <NewStudioImportDetectionsLabelMapper
        {...defaultProps}
        detectorType={null}
      />
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(
      screen.getByText(
        'This detector type can import detections from this monitoring, but it must exclude the annotations.'
      )
    ).toBeInTheDocument();
  });

  it('renders antd Alert when monitoring detector type differs from current detector', () => {
    const monitoringWithDifferentDetectorType = {
      ...mockMonitoring,
      detection: {
        ...mockMonitoring.detection,
        network: {
          ...mockMonitoring.detection.network,
          detectorType: DETECTOR_TYPES.GENERAL,
        },
      },
    };

    render(
      <NewStudioImportDetectionsLabelMapper
        {...defaultProps}
        monitoring={monitoringWithDifferentDetectorType}
      />
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(
      screen.getByText(
        'This monitoring is of a different detector type than the current detector. Therefore, you can still import detections from this monitoring but it must exclude the annotations.'
      )
    ).toBeInTheDocument();
  });

  it('renders label mapping for segmentation detector imports', () => {
    const segmentationMonitoring = {
      ...mockMonitoring,
      detection: {
        ...mockMonitoring.detection,
        network: {
          ...mockMonitoring.detection.network,
          detectorType: DETECTOR_TYPES.PANOPTIC,
        },
      },
    };

    render(
      <NewStudioImportDetectionsLabelMapper
        {...defaultProps}
        detectorType={DETECTOR_TYPES.PANOPTIC}
        monitoring={segmentationMonitoring}
      />
    );

    expect(screen.getByText(MAPPING_TITLE)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
