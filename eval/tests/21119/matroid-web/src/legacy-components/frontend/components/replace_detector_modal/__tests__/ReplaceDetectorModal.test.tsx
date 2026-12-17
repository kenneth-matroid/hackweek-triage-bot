/* eslint-disable no-magic-numbers */
import React from 'react';
import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Detector, FeedTask, Stream } from '@matroid/types/frontend_schemas';
import ReplaceDetectorModal from '../ReplaceDetectorModal';
import { rest } from 'msw';
import { setupServer } from 'msw/node';
import userEvent from '@testing-library/user-event';
import { getOutputLabelNames } from '@matroid/common/src/detector/network_labels';

Object.defineProperty(window, '$', {
  value: () => ({
    removeClass: () => {},
    addClass: () => {},
  }),
});

jest.mock('sweetalert2', () => ({
  fire: jest.fn(),
}));

const detector = {
  _id: '641f88932fdb69217937aca9',
  humanName: 'My Detector',
  detectorType: 'single_shot_detector',
} as Detector;

const candidateDetectors = [
  {
    _id: '641f88932fdb69217937acc0',
    humanName: 'My Candidate Detector 1',
    outputToHumanLabel: ['Person', 'Cat'],
    detectorType: 'general',
  },
  {
    _id: '641f88932fdb69217937acc1',
    humanName: 'My Candidate Detector 2',
    outputToHumanLabel: ['cat', 'dog'],
    detectorType: 'panoptic',
  },
];

const labelNamesToDetect = ['Cat', 'Dog'];
const thresholds = ['.5', '.141592653589793238'];
const monitorings = [
  {
    _id: '641f88932fdb69217937acb0',
    feed: {
      name: 'My Stream 1',
    },
    detection: {
      labelNamesToDetect,
      thresholds,
    },
  },
  {
    _id: '641f88932fdb69217937acb1',
    feed: {
      name: 'My Stream 2',
    },
    detection: {
      labelNamesToDetect,
      thresholds,
    },
  },
] as FeedTask[];

const server = setupServer(
  rest.get('/api/user_detectors', (req, res, ctx) => {
    return res(ctx.json(candidateDetectors));
  }),
  rest.post('/api/feedtasks/duplicate', async (req, res, ctx) => {
    const reqBody = await req.json();
    const hasExpectedMonitorings = monitorings.every(({ _id }) =>
      reqBody.monitoringIds.includes(_id)
    );
    const hasExpectedReplacementDetector =
      reqBody.replacementDetectorData.detectorId === candidateDetectors[1]._id;

    return hasExpectedMonitorings && hasExpectedReplacementDetector
      ? res(ctx.json({}))
      : res(ctx.status(400));
  })
);

const renderWithQueryClient = (
  component: React.ReactElement<any, string | React.JSXElementConstructor<any>>,
  queryClient?: QueryClient
) => {
  return render(
    <QueryClientProvider client={queryClient || new QueryClient()}>
      {component}
    </QueryClientProvider>
  );
};
describe('<ReplaceDetectorModal />', () => {
  beforeAll(() => {
    server.listen();
  });
  afterEach(() => {
    server.resetHandlers();
    jest.clearAllMocks();
  });

  afterAll(() => {
    server.close();
  });

  const onCancelMock = jest.fn();
  const defaultProps = {
    open: true,
    onCancel: onCancelMock(),
    originalDetector: detector,
    monitorings: monitorings,
  };

  it('should render with the correct data', async () => {
    const user = userEvent.setup();

    const { getByText, getByRole, findByText } = renderWithQueryClient(
      <ReplaceDetectorModal {...defaultProps} />
    );

    expect(getByText(detector.humanName)).toBeInTheDocument();

    for (const { feed } of monitorings) {
      expect(getByText((feed as unknown as Stream).name)).toBeInTheDocument();
    }

    const candidateDetectorSelectInput = getByRole('combobox');
    await user.click(candidateDetectorSelectInput);
    for (const candidateDetector of candidateDetectors) {
      const detectorOption = await findByText(candidateDetector.humanName);
      expect(detectorOption).toBeInTheDocument();
    }

    const cancelButton = getByRole('button', {
      name: /cancel/i,
    });
    await user.click(cancelButton);
    expect(onCancelMock).toHaveBeenCalledTimes(1);
  });

  it('should not render the label mapping input if perfect match', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });

    const { getByText, getByRole, queryByText, findByText } =
      renderWithQueryClient(<ReplaceDetectorModal {...defaultProps} />);

    const replaceDetectorButton = getByRole('button', {
      name: /replace detector/i,
    });
    await user.click(replaceDetectorButton);
    expect(getByText(/please select a detector/i)).toBeInTheDocument();

    const candidateDetectorSelectInput = getByRole('combobox');
    await user.click(candidateDetectorSelectInput);
    const candidateDetectorOption = await findByText(
      candidateDetectors[1].humanName
    );
    await user.click(candidateDetectorOption);

    const labelMappingHeader = queryByText(/label mapping:/i);
    expect(labelMappingHeader).toBeNull();

    const submitButton = getByRole('button', { name: /replace detector/i });
    expect(submitButton).toBeInTheDocument();
    await user.click(submitButton);

    const loadingMessage = await findByText(/Replacing Detector/i);
    expect(loadingMessage).toBeInTheDocument();
  });
  it('should render the label mapping input if not perfect match', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });

    const { getByText, getByRole, getByTestId, findByText, findAllByRole } =
      renderWithQueryClient(<ReplaceDetectorModal {...defaultProps} />);

    const replaceDetectorButton = getByRole('button', {
      name: /replace detector/i,
    });
    await user.click(replaceDetectorButton);
    expect(getByText(/please select a detector/i)).toBeInTheDocument();

    const candidateDetectorSelectInput = getByRole('combobox');
    await user.click(candidateDetectorSelectInput);
    const candidateDetectorOption = await findByText(
      candidateDetectors[0].humanName
    );
    await user.click(candidateDetectorOption);

    const labelMappingHeader = getByText(/label mapping:/i);
    expect(labelMappingHeader).toBeInTheDocument();

    const submitButton = getByRole('button', { name: /replace detector/i });
    expect(submitButton).toBeInTheDocument();
    await user.click(submitButton);

    expect(
      getByText(
        /Please make sure that all of the old labels have an associated label./i
      )
    ).toBeInTheDocument();

    for (const prevLabelName of labelNamesToDetect) {
      const labelMappingInputContainer = getByTestId(
        `${prevLabelName}-mapping-input`
      );
      expect(labelMappingInputContainer).toBeInTheDocument();
      const mappingInput = labelMappingInputContainer.querySelector('input');
      expect(mappingInput).toBeInTheDocument();
      await user.click(mappingInput!);
      for (const newLabel of getOutputLabelNames(candidateDetectors[0])) {
        const labelOption = await findAllByRole('option', {
          name: new RegExp(newLabel, 'i'),
        });
        expect(labelOption.length).toBeGreaterThan(0);
      }
    }
  });

  it('should narrow the label mapping options to the typed search text', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });

    const { getByRole, getByTestId, findByText, findByRole, queryByRole } =
      renderWithQueryClient(<ReplaceDetectorModal {...defaultProps} />);

    await user.click(getByRole('button', { name: /replace detector/i }));
    await user.click(getByRole('combobox'));
    await user.click(await findByText(candidateDetectors[0].humanName));

    const mappingInput =
      getByTestId('Dog-mapping-input').querySelector('input')!;
    await user.click(mappingInput);
    await user.keyboard('per');

    expect(await findByRole('option', { name: /person/i })).toBeInTheDocument();
    expect(queryByRole('option', { name: /^cat$/i })).not.toBeInTheDocument();
  });
});
