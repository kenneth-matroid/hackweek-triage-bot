/* eslint-disable no-magic-numbers */
import React from 'react';
import {
  render,
  screen,
  waitFor,
  fireEvent,
  act,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { rest } from 'msw';
import { setupServer } from 'msw/node';
import * as ReactQuery from '@tanstack/react-query';
import AutoAnnotateModal from '../AutoAnnotateModal';
import { MAX_LABEL_LENGTH } from '@matroid/common/src/client/frontend_constants';

// eslint-disable-next-line no-magic-numbers
const EXTENDED_TIMEOUT = 15 * 1000;

// ─── Module mocks ────────────────────────────────────────────────────────────

jest.mock('../../NewStudioProvider', () => ({
  useNewStudioContext: jest.fn(),
}));

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useMutation: jest.fn(),
}));

jest.mock('@matroid/common/src/client/frontend_utils', () => ({
  ...jest.requireActual('@matroid/common/src/client/frontend_utils'),
  swal: jest.fn().mockResolvedValue({ isConfirmed: true }),
  setPrimaryScrollbarVisibility: jest.fn(),
}));

// ─── Imports after mocks ──────────────────────────────────────────────────────

import * as NewStudioProvider from '../../NewStudioProvider';
import { swal } from '@matroid/common/src/client/frontend_utils';

// ─── MSW server ──────────────────────────────────────────────────────────────

const defaultTemplateDetector = {
  _id: 'template-abc',
  humanName: 'Default template',
  customDetector: {
    isDefaultOpenSetTemplate: true,
    dependentNetworks: {
      OPEN_SET_DET: 'dep-detector-id',
    },
  },
};

const openSetOption = {
  title: 'Open set lite',
  description: 'Lite version',
  detector: { _id: 'open-set-lite-id', humanName: 'Open Set Lite' },
  order: 0,
};

const fewShotOption = {
  title: 'Few Shot Max',
  description: 'Few-shot localizer',
  detector: { _id: 'few-shot-id', humanName: 'Few Shot Max' },
  order: 0,
};

const makeAnnotatedImage = (id: string, filename: string) => ({
  _id: id,
  createdAt: '2024-01-01T00:00:00.000Z',
  image: { file: { url: `/media/im/${filename}` } },
});

const server = setupServer(
  rest.get('/api/user_detectors', (_req, res, ctx) => res(ctx.json([]))),
  rest.get('/api/public_detectors', (_req, res, ctx) =>
    res(ctx.json({ networks: [defaultTemplateDetector] }))
  ),
  rest.get('/api/custom_detector_options', (req, res, ctx) =>
    res(
      ctx.json({
        customDetectorOptions:
          req.url.searchParams.get('optionType') === 'few_shot'
            ? [fewShotOption]
            : [openSetOption],
      })
    )
  ),
  rest.get('/api/datasets/:datasetId', (_req, res, ctx) =>
    res(
      ctx.json({
        dataset: { annotatedImages: [makeAnnotatedImage('img-1', 'test.jpg')] },
        imageCount: 1,
      })
    )
  ),
  rest.get('/api/detector/:detectorId/serving', (_req, res, ctx) =>
    res(ctx.json({ serving: true }))
  )
);

// ─── Test helpers ─────────────────────────────────────────────────────────────

const mockDatasetLabel = {
  _id: 'label-id-1',
  humanName: 'Cat',
  color: '#ff0000',
};

const mockHardInvalidateDatasets = jest.fn();
// TODO fix this test
const classifyAndSaveAsyncMock = jest.fn().mockResolvedValue({ savedCount: 1 });

const renderWithQueryClient = (ui: React.ReactElement) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
  );
};

const setLabel = async (label: string) => {
  const user = userEvent.setup();
  const selectContainer = screen.getByTestId('detector-label-input');
  const input = selectContainer.querySelector('input') as HTMLInputElement;
  await user.click(input);
  await user.type(input, label);
  await user.keyboard('{Tab}');
};

const defaultProps = {
  handleClose: jest.fn(),
  visible: true,
  datasetId: 'dataset-123',
};

// AutoAnnotateModal's withRetry uses 1s + 2s backoff between attempts, so a
// 3-attempt chain takes ≥3s in real time. Add navigation + label-mapping
// setup time on top and the test can blow past Jest's 5s default test
// timeout on slower CI runners.
const RETRY_WAIT_FOR_TIMEOUT_MS = 15000;

// ─── describe ────────────────────────────────────────────────────────────────

describe('AutoAnnotateModal', () => {
  beforeAll(() => {
    server.listen();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    // mockReset clears the once-implementation queue (clearAllMocks does not),
    // preventing unconsumed mockRejectedValueOnce entries from bleeding across tests.
    classifyAndSaveAsyncMock.mockReset().mockResolvedValue({ savedCount: 0 });
    // Same hazard for swal: tests queue per-call dialog results via
    // mockResolvedValueOnce, and an unconsumed entry would otherwise leak into a
    // later test's first swal call. Drain the queue and restore the default.
    (swal as jest.Mock).mockReset().mockResolvedValue({ isConfirmed: true });

    (NewStudioProvider.useNewStudioContext as jest.Mock).mockReturnValue({
      labels: [mockDatasetLabel],
      detector: null,
      hardInvalidateDatasets: mockHardInvalidateDatasets,
    });

    // useAutoAnnotateClassification uses `mutate` internally; the modal uses
    // `mutateAsync`. The few-shot "recommended references" mutation (keyed
    // 'fewShotRecommendedReferences') needs to actually run its mutationFn +
    // onSuccess so the selection populates, so we special-case it.
    (ReactQuery.useMutation as jest.Mock).mockImplementation((options: any) => {
      if (options?.mutationKey?.[0] === 'fewShotRecommendedReferences') {
        return {
          mutate: (variables: any) => {
            Promise.resolve(options.mutationFn(variables)).then((data) =>
              options.onSuccess?.(data)
            );
          },
          mutateAsync: jest.fn(),
        };
      }

      return {
        mutate: jest.fn(),
        mutateAsync: classifyAndSaveAsyncMock,
      };
    });
  });

  afterEach(() => {
    server.resetHandlers();
  });

  afterAll(() => {
    server.close();
  });

  // ── Rendering ──────────────────────────────────────────────────────────────

  describe('initial rendering', () => {
    it('shows the modal title, step labels, and action buttons', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Auto-Annotate Dataset')).toBeInTheDocument();
        expect(screen.getByText('Preview')).toBeInTheDocument();
        expect(screen.getByText('Review')).toBeInTheDocument();
        expect(screen.getByText('Cancel')).toBeInTheDocument();
        expect(screen.getByText('Previous')).toBeInTheDocument();
        expect(screen.getByText('Finalize Labels')).toBeInTheDocument();
      });
    });

    it('shows a loading spinner while fetching the default template', () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      expect(screen.getByTestId('spin-container')).toBeInTheDocument();
    });

    it('falls back to existing-detector mode when no default open-set template is returned', async () => {
      // Neither the open-set template nor the few-shot template is available
      // in this environment. We should still be able to use the
      // existing-detector flow rather than surfacing an unavailability message
      // that takes down the whole modal.
      server.use(
        rest.get('/api/public_detectors', (_req, res, ctx) =>
          res(ctx.json({ networks: [] }))
        ),
        rest.get('/api/custom_detector_options', (_req, res, ctx) =>
          res(ctx.json({ customDetectorOptions: [] }))
        )
      );

      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        // Existing-detector picker is rendered
        expect(
          screen.getByTestId('trained-detector-select')
        ).toBeInTheDocument();
      });

      // The Annotation method dropdown is suppressed when only the
      // existing-detector method is available.
      expect(
        screen.queryByTestId('annotation-method-toggle')
      ).not.toBeInTheDocument();

      // And the old feature-unavailable copy is gone.
      expect(
        screen.queryByText(/This feature is not available in your environment/)
      ).not.toBeInTheDocument();
    });
  });

  // ── Button states ──────────────────────────────────────────────────────────

  describe('button disabled states on step 0', () => {
    it('Previous button is disabled on step 0', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: 'Previous' })
        ).toBeInTheDocument();
      });

      expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    });

    it('"Finalize Labels" is disabled when no labels are entered', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: 'Finalize Labels' })
        ).toBeInTheDocument();
      });

      expect(
        screen.getByRole('button', { name: 'Finalize Labels' })
      ).toBeDisabled();
    });

    it('"Finalize Labels" is enabled after entering a label', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Add Labels')).toBeInTheDocument();
      });

      await setLabel('person');

      expect(
        screen.getByRole('button', { name: 'Finalize Labels' })
      ).not.toBeDisabled();
    });

    it('"Finalize Labels" remains disabled when a label longer than 64 characters is typed (rejected by validation)', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Add Labels')).toBeInTheDocument();
      });

      // The too-long label is rejected by LabelInput validation so promptLabels stays empty
      await setLabel('a'.repeat(MAX_LABEL_LENGTH + 1));

      expect(
        screen.getByRole('button', { name: 'Finalize Labels' })
      ).toBeDisabled();
    });

    it('"Finalize Labels" is enabled after entering a valid label following a too-long attempt', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Add Labels')).toBeInTheDocument();
      });

      await setLabel('a'.repeat(MAX_LABEL_LENGTH + 1));

      expect(
        screen.getByRole('button', { name: 'Finalize Labels' })
      ).toBeDisabled();

      await setLabel('valid-label');

      expect(
        screen.getByRole('button', { name: 'Finalize Labels' })
      ).not.toBeDisabled();
    });
  });

  // ── Step navigation ────────────────────────────────────────────────────────

  describe('step navigation', () => {
    it('navigates to step 1 when "Finalize Labels" is clicked after entering a label', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Add Labels')).toBeInTheDocument();
      });

      await setLabel('person');
      fireEvent.click(screen.getByRole('button', { name: 'Finalize Labels' }));

      await waitFor(() => {
        expect(
          screen.getByText('Step 2 - Save Annotations')
        ).toBeInTheDocument();
      });
    });

    it('"Previous" button goes back to step 0 from step 1', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Add Labels')).toBeInTheDocument();
      });

      await setLabel('person');
      fireEvent.click(screen.getByRole('button', { name: 'Finalize Labels' }));

      await waitFor(() => {
        expect(
          screen.getByText('Step 2 - Save Annotations')
        ).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: 'Previous' }));

      await waitFor(() => {
        expect(screen.getByText('Add Labels')).toBeInTheDocument();
        expect(
          screen.queryByText('Step 2 - Save Annotations')
        ).not.toBeInTheDocument();
      });
    });
  });

  // ── Save Annotations button states ────────────────────────────────────────

  describe('"Save Annotations" button states on step 1', () => {
    const navigateToStep1 = async (label: string) => {
      await waitFor(() => {
        expect(screen.getByText('Add Labels')).toBeInTheDocument();
      });
      await setLabel(label);
      fireEvent.click(screen.getByRole('button', { name: 'Finalize Labels' }));
      await waitFor(() => {
        expect(
          screen.getByText('Step 2 - Save Annotations')
        ).toBeInTheDocument();
      });
    };

    it('is disabled when the prompt label has no fuzzy match to any dataset label', async () => {
      // 'dog' does not fuzzy-match 'Cat' at threshold 0.3 → LabelMapping leaves it unmapped
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);
      await navigateToStep1('dog');

      expect(
        screen.getByRole('button', { name: /Start annotating.*images/ })
      ).toBeDisabled();
    });

    it('is enabled once LabelMapping auto-maps the prompt label via fuzzy matching', async () => {
      // 'Cat' is an exact (case-insensitive) match to dataset label 'Cat' → auto-mapped on mount
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);
      await navigateToStep1('Cat');

      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        ).not.toBeDisabled();
      });
    });

    it('renders label options outside the modal so the scrolling step cannot clip them', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);
      await navigateToStep1('dog');

      const select = screen.getByTestId('dog-mapping-input');
      fireEvent.mouseDown(select.querySelector('.ant-select-content')!);
      const option = await waitFor(() => {
        const catOption = document.querySelector<HTMLElement>(
          '.ant-select-item-option[title="Cat"]'
        );
        expect(catOption).not.toBeNull();

        return catOption!;
      });

      const dropdown = option.closest('.ant-select-dropdown');
      expect(dropdown).not.toBeNull();
      expect(screen.getByRole('dialog').contains(dropdown)).toBe(false);
    });
  });

  // ── Submit behavior ────────────────────────────────────────────────────────

  describe('handleSubmit', () => {
    // 'Cat' fuzzy-matches the dataset label 'Cat' — LabelMapping auto-maps on mount
    const navigateToStep1AndMapLabels = async () => {
      await waitFor(() => {
        expect(screen.getByText('Add Labels')).toBeInTheDocument();
      });
      await setLabel('Cat');
      fireEvent.click(screen.getByRole('button', { name: 'Finalize Labels' }));
      await waitFor(() => {
        expect(
          screen.getByText('Step 2 - Save Annotations')
        ).toBeInTheDocument();
      });
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        ).not.toBeDisabled();
      });
    };

    it('shows success swal after processing completes', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);
      await navigateToStep1AndMapLabels();

      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        );
      });

      await waitFor(() => {
        expect(swal).toHaveBeenCalledWith(
          expect.objectContaining({
            icon: 'success',
            title: 'Success',
          })
        );
      });
    });

    it('removes the beforeunload guard after a successful save', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);
      await navigateToStep1AndMapLabels();

      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        );
      });

      await waitFor(() => {
        expect(swal).toHaveBeenCalledWith(
          expect.objectContaining({ icon: 'success', title: 'Success' })
        );
      });

      // The "while processing" beforeunload guard must be torn down once the
      // save completes; otherwise Chrome shows "Changes you made may not be
      // saved." when the user navigates away after a finished save.
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    });

    it('retries classifyAndSaveAsync and succeeds on second attempt', async () => {
      classifyAndSaveAsyncMock.mockRejectedValueOnce(
        new Error('transient error')
      );
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);
      await navigateToStep1AndMapLabels();

      fireEvent.click(
        screen.getByRole('button', { name: /Start annotating.*images/ })
      );
      await waitFor(
        () => {
          expect(swal).toHaveBeenCalledWith(
            expect.objectContaining({ icon: 'success', title: 'Success' })
          );
        },
        { timeout: 5000 }
      );
      expect(classifyAndSaveAsyncMock).toHaveBeenCalledTimes(2);
      const html = (swal as jest.Mock).mock.calls[0][0].html as string;
      expect(html).not.toContain('Failed to annotate');
    });

    // withRetry uses 1s + 2s backoff between attempts, so the full
    // 3-attempt chain takes ≥3s in real time. With navigation + label
    // mapping setup on top, the test can run past Jest's 5s default
    // timeout on slower CI runners so bump to 20s
    it(
      'shows error swal with progress and closes the modal when all retries are exhausted',
      async () => {
        const consoleError = jest
          .spyOn(console, 'error')
          .mockImplementation(() => {});
        classifyAndSaveAsyncMock
          .mockRejectedValueOnce(new Error('fail 1'))
          .mockRejectedValueOnce(new Error('fail 2'))
          .mockRejectedValueOnce(new Error('fail 3'));
        renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);
        await navigateToStep1AndMapLabels();

        fireEvent.click(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        );

        await waitFor(
          () => {
            expect(swal).toHaveBeenCalledWith(
              expect.objectContaining({ icon: 'error', title: 'Error' })
            );
          },
          { timeout: RETRY_WAIT_FOR_TIMEOUT_MS }
        );

        // Success swal must NOT be shown
        expect(swal).not.toHaveBeenCalledWith(
          expect.objectContaining({ icon: 'success', title: 'Success' })
        );

        // Error message reports annotations saved before failure (none in this case)
        const errorCall = (swal as jest.Mock).mock.calls.find(
          (c) => c[0]?.icon === 'error'
        );
        expect(errorCall[0].html).toContain(
          'Successfully annotated 0 images before the error occurred'
        );

        // Modal closes after the error swal is dismissed
        await waitFor(() => {
          expect(defaultProps.handleClose).toHaveBeenCalled();
        });
        expect(consoleError).toHaveBeenCalledWith(
          'Error saving annotations:',
          expect.objectContaining({ message: 'fail 3' })
        );
        consoleError.mockRestore();
      },
      EXTENDED_TIMEOUT
    );

    it(
      'stops processing remaining pages after a batch error',
      async () => {
        const consoleError = jest
          .spyOn(console, 'error')
          .mockImplementation(() => {});
        // Override dataset response to span 2 pages of 10 images each.
        // The fetchQuery loop in handleSubmit sees totalPages = ceil(20/10) = 2.
        server.use(
          rest.get('/api/datasets/:datasetId', (_req, res, ctx) =>
            res(
              ctx.json({
                dataset: {
                  annotatedImages: [makeAnnotatedImage('img-1', 'test.jpg')],
                },
                imageCount: 20,
              })
            )
          )
        );

        // Matches the defaultMaxAttempts in withRetry (AutoAnnotateModal.tsx)
        const RETRIES_PER_BATCH = 3;
        classifyAndSaveAsyncMock
          .mockRejectedValueOnce(new Error('fail 1'))
          .mockRejectedValueOnce(new Error('fail 2'))
          .mockRejectedValueOnce(new Error('fail 3'));

        renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);
        await navigateToStep1AndMapLabels();

        fireEvent.click(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        );

        await waitFor(
          () => {
            expect(swal).toHaveBeenCalledWith(
              expect.objectContaining({ icon: 'error', title: 'Error' })
            );
          },
          { timeout: RETRY_WAIT_FOR_TIMEOUT_MS }
        );

        // RETRIES_PER_BATCH calls on page 1, then loop must abort — no
        // page-2 call. If the loop continued, classifyAndSaveAsyncMock would
        // be invoked one more time (resolving via the default mock).
        expect(classifyAndSaveAsyncMock).toHaveBeenCalledTimes(
          RETRIES_PER_BATCH
        );
        expect(consoleError).toHaveBeenCalledWith(
          'Error saving annotations:',
          expect.objectContaining({ message: 'fail 3' })
        );
        consoleError.mockRestore();
      },
      // Same retry-backoff timing rationale as the test above.
      EXTENDED_TIMEOUT
    );

    it('surfaces the threshold gap when some images have no qualifying predictions', async () => {
      // 1 image processed but 0 images received annotations (none of its
      // predictions cleared the confidence threshold).
      classifyAndSaveAsyncMock.mockResolvedValue({
        savedCount: 0,
      });
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);
      await navigateToStep1AndMapLabels();

      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        );
      });

      await waitFor(() => {
        expect(swal).toHaveBeenCalledWith(
          expect.objectContaining({ icon: 'success', title: 'Success' })
        );
      });
      const html = (swal as jest.Mock).mock.calls[0][0].html as string;
      // The message reports annotated-of-processed and explains the gap so the
      // lower count is not mistaken for a miscount.
      expect(html).toContain('Annotated 0 of 1 images');
      expect(html).toContain(
        '1 image had no detections above the confidence threshold'
      );
    });
  });

  // ── Cancel behavior ────────────────────────────────────────────────────────

  describe('cancel behavior', () => {
    it('calls handleClose when Cancel is clicked while not processing', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Cancel')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByText('Cancel'));

      expect(defaultProps.handleClose).toHaveBeenCalled();
    });

    it('does not show error swal when classification fails after cancel is confirmed', async () => {
      // Use a deferred promise so we control exactly when the rejection fires
      let rejectClassify!: (err: Error) => void;
      classifyAndSaveAsyncMock.mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectClassify = reject;
          })
      );

      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Add Labels')).toBeInTheDocument();
      });

      await setLabel('Cat');
      fireEvent.click(screen.getByRole('button', { name: 'Finalize Labels' }));
      await waitFor(() => {
        expect(
          screen.getByText('Step 2 - Save Annotations')
        ).toBeInTheDocument();
      });
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        ).not.toBeDisabled();
      });

      // Begin processing
      fireEvent.click(
        screen.getByRole('button', { name: /Start annotating.*images/ })
      );

      // Wait until classifyAndSaveAsync has actually been invoked so rejectClassify is set
      await waitFor(() => {
        expect(classifyAndSaveAsyncMock).toHaveBeenCalled();
      });

      // Cancel while classify is in-flight
      (swal as jest.Mock).mockResolvedValueOnce({ isConfirmed: true });
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => {
        expect(defaultProps.handleClose).toHaveBeenCalled();
      });

      // Now trigger the rejection inside act so React processes all resulting updates
      await act(async () => {
        rejectClassify(new Error('classify failed'));
      });

      // Error swal must NOT have been shown; cancellation swal should appear instead.
      // Allow extra time for the retry backoff delay (up to 1s) before the swal fires.
      await waitFor(
        () => {
          expect(swal).toHaveBeenCalledWith(
            expect.objectContaining({ icon: 'info', title: 'Cancelled' })
          );
        },
        { timeout: 5000 }
      );
      expect(swal).not.toHaveBeenCalledWith(
        expect.objectContaining({ icon: 'error' })
      );
    });

    it('shows confirmation swal when Cancel is clicked while processing', async () => {
      // Make classify never resolve so isProcessing stays true
      classifyAndSaveAsyncMock.mockImplementationOnce(
        () => new Promise(() => {})
      );

      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Add Labels')).toBeInTheDocument();
      });

      // 'Cat' auto-maps to dataset label 'Cat' — Save is enabled without manual selection
      await setLabel('Cat');
      fireEvent.click(screen.getByRole('button', { name: 'Finalize Labels' }));
      await waitFor(() => {
        expect(
          screen.getByText('Step 2 - Save Annotations')
        ).toBeInTheDocument();
      });
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        ).not.toBeDisabled();
      });

      // Begin processing (don't await - classify will never resolve)
      fireEvent.click(
        screen.getByRole('button', { name: /Start annotating.*images/ })
      );

      // Wait for isProcessing to be true (Save button becomes disabled)
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        ).toBeDisabled();
      });

      // Cancel while processing → should show warning swal
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

      await waitFor(() => {
        expect(swal).toHaveBeenCalledWith(
          expect.objectContaining({
            icon: 'warning',
            title: 'Are you sure?',
          })
        );
      });
    });
  });

  // ── Excluded labels ────────────────────────────────────────────────────────

  describe('excluded labels section', () => {
    it('displays existing dataset labels in the Excluded Labels section', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        // The label's humanName should appear in the excluded labels list
        expect(screen.getByText('Cat')).toBeInTheDocument();
        expect(screen.getByText('Excluded Labels')).toBeInTheDocument();
      });
    });

    it('shows "Include All" button when all labels are excluded by default', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Include All')).toBeInTheDocument();
      });
    });

    it('clicking "Include All" changes button to "Exclude All"', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Include All')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByText('Include All'));

      await waitFor(() => {
        expect(screen.getByText('Exclude All')).toBeInTheDocument();
        expect(screen.queryByText('Include All')).not.toBeInTheDocument();
      });
    });

    it('clicking "Exclude All" from included state changes button back to "Include All"', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Include All')).toBeInTheDocument();
      });

      // First include all
      fireEvent.click(screen.getByText('Include All'));
      await waitFor(() => {
        expect(screen.getByText('Exclude All')).toBeInTheDocument();
      });

      // Then exclude all again
      fireEvent.click(screen.getByText('Exclude All'));
      await waitFor(() => {
        expect(screen.getByText('Include All')).toBeInTheDocument();
      });
    });
  });

  // ── Label pagination ──────────────────────────────────────────────────────

  describe('label pagination', () => {
    const makeManyLabels = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        _id: `label-id-${i}`,
        humanName: `Label ${String(i).padStart(2, '0')}`,
        color: '#ff0000',
      }));

    it('shows only first 5 labels when there are more than 5', async () => {
      (NewStudioProvider.useNewStudioContext as jest.Mock).mockReturnValue({
        labels: makeManyLabels(15),
        detector: null,
        hardInvalidateDatasets: mockHardInvalidateDatasets,
      });

      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Label 00')).toBeInTheDocument();
        expect(screen.getByText('Label 04')).toBeInTheDocument();
        expect(screen.queryByText('Label 05')).not.toBeInTheDocument();
        expect(screen.getByText('Show all labels (15)')).toBeInTheDocument();
      });
    });

    it('shows all labels after clicking "Show all labels"', async () => {
      (NewStudioProvider.useNewStudioContext as jest.Mock).mockReturnValue({
        labels: makeManyLabels(15),
        detector: null,
        hardInvalidateDatasets: mockHardInvalidateDatasets,
      });

      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Show all labels (15)')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByText('Show all labels (15)'));

      await waitFor(() => {
        expect(screen.getByText('Label 14')).toBeInTheDocument();
        expect(screen.getByText('Show fewer labels')).toBeInTheDocument();
      });
    });

    it('does not show a pagination button when there are 10 or fewer labels', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(screen.queryByText(/Show all labels/)).not.toBeInTheDocument();
      });
    });
  });

  // ── Overwrite warning ─────────────────────────────────────────────────────

  describe('overwrite warning', () => {
    const OVERWRITE_WARNING_TITLE =
      'Warning: Existing Annotations May Be Overwritten';

    // Helper: include all labels (removes them from desiredLabelsToOmit),
    // then navigate to step 2 with 'Cat' auto-mapped to the 'Cat' dataset label
    const navigateToStep1WithLabelIncluded = async () => {
      await waitFor(() => {
        expect(screen.getByText('Add Labels')).toBeInTheDocument();
      });
      // Remove 'Cat' from excluded labels so the warning triggers
      fireEvent.click(screen.getByText('Include All'));
      await setLabel('Cat');
      fireEvent.click(screen.getByRole('button', { name: 'Finalize Labels' }));
      await waitFor(() => {
        expect(
          screen.getByText('Step 2 - Save Annotations')
        ).toBeInTheDocument();
      });
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        ).not.toBeDisabled();
      });
    };

    it('does NOT show overwrite warning when all mapped labels are excluded', async () => {
      // Default state: 'Cat' IS in desiredLabelsToOmit — no warning expected
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);
      await waitFor(() =>
        expect(screen.getByText('Add Labels')).toBeInTheDocument()
      );
      await setLabel('Cat');
      fireEvent.click(screen.getByRole('button', { name: 'Finalize Labels' }));
      await waitFor(() =>
        expect(
          screen.getByText('Step 2 - Save Annotations')
        ).toBeInTheDocument()
      );
      await waitFor(() =>
        expect(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        ).not.toBeDisabled()
      );

      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        );
      });

      await waitFor(() => {
        expect(swal).toHaveBeenCalledWith(
          expect.objectContaining({ icon: 'success', title: 'Success' })
        );
      });
      expect(swal).not.toHaveBeenCalledWith(
        expect.objectContaining({
          title: OVERWRITE_WARNING_TITLE,
        })
      );
    });

    it('shows overwrite warning swal when mapped label is not excluded', async () => {
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);
      await navigateToStep1WithLabelIncluded();

      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        );
      });

      await waitFor(() => {
        expect(swal).toHaveBeenCalledWith(
          expect.objectContaining({
            icon: 'warning',
            title: OVERWRITE_WARNING_TITLE,
          })
        );
      });
      const html = (swal as jest.Mock).mock.calls[0][0].html as string;
      expect(html).toContain('Cat');

      // The default mock confirms the warning, so annotation is now running.
      // Let it finish here or its success dialog lands during the next test.
      await waitFor(() => {
        expect(swal).toHaveBeenCalledWith(
          expect.objectContaining({ icon: 'success', title: 'Success' })
        );
      });
    });

    it('does not proceed with processing when user dismisses overwrite warning', async () => {
      (swal as jest.Mock).mockImplementation(
        async ({ title }: { title?: string }) => ({
          isConfirmed: title !== OVERWRITE_WARNING_TITLE,
        })
      );
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);
      await navigateToStep1WithLabelIncluded();

      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        );
      });

      await waitFor(() => {
        expect(swal).toHaveBeenCalledWith(
          expect.objectContaining({
            title: OVERWRITE_WARNING_TITLE,
          })
        );
      });
      expect(classifyAndSaveAsyncMock).not.toHaveBeenCalled();
    });

    it('proceeds with processing when user confirms overwrite warning', async () => {
      // swal default mock returns { isConfirmed: true } — warning is confirmed
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);
      await navigateToStep1WithLabelIncluded();

      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        );
      });

      await waitFor(() => {
        expect(swal).toHaveBeenCalledWith(
          expect.objectContaining({
            title: OVERWRITE_WARNING_TITLE,
          })
        );
      });
      await waitFor(() => {
        expect(swal).toHaveBeenCalledWith(
          expect.objectContaining({ icon: 'success', title: 'Success' })
        );
      });
    });
  });

  // ── Previous button while processing ─────────────────────────────────────

  describe('"Previous" button while processing', () => {
    it('is disabled while annotations are being saved', async () => {
      // Make classify never resolve so isProcessing stays true
      classifyAndSaveAsyncMock.mockImplementationOnce(
        () => new Promise(() => {})
      );

      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Add Labels')).toBeInTheDocument();
      });

      await setLabel('Cat');
      fireEvent.click(screen.getByRole('button', { name: 'Finalize Labels' }));
      await waitFor(() => {
        expect(
          screen.getByText('Step 2 - Save Annotations')
        ).toBeInTheDocument();
      });
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        ).not.toBeDisabled();
      });

      // Begin processing (don't await - classify will never resolve)
      fireEvent.click(
        screen.getByRole('button', { name: /Start annotating.*images/ })
      );

      // Wait for isProcessing to be true (Save button becomes disabled)
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        ).toBeDisabled();
      });

      // Previous button must also be disabled while processing
      expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    });
  });

  // ── State reset on reopen ─────────────────────────────────────────────────

  describe('state reset when modal reopens', () => {
    it('resets to step 0 when the modal is reopened', async () => {
      const { rerender } = renderWithQueryClient(
        <AutoAnnotateModal {...defaultProps} visible={true} />
      );

      await waitFor(() => {
        expect(screen.getByText('Add Labels')).toBeInTheDocument();
      });

      await setLabel('fish');
      fireEvent.click(screen.getByRole('button', { name: 'Finalize Labels' }));

      await waitFor(() => {
        expect(
          screen.getByText('Step 2 - Save Annotations')
        ).toBeInTheDocument();
      });

      // Close and reopen
      rerender(
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <AutoAnnotateModal {...defaultProps} visible={false} />
        </QueryClientProvider>
      );

      rerender(
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <AutoAnnotateModal {...defaultProps} visible={true} />
        </QueryClientProvider>
      );

      await waitFor(() => {
        // Should be back on step 0 showing the preview page content
        expect(screen.getByText('Finalize Labels')).toBeInTheDocument();
      });
    });
  });

  // ── Trained-detector source mode ────────────────────────────

  describe('existing-detector annotation method', () => {
    const TRAINED_DETECTOR_ID = 'trained-det-1';
    const trainedDetectorPayload = {
      _id: TRAINED_DETECTOR_ID,
      humanName: 'My Trained DETECT',
      detectorType: 'single_shot_detector',
      state: 'trained',
      outputToHumanLabel: ['cat', 'dog'],
    };

    const useTrainedDetectorEnvironment = (): void => {
      server.use(
        // DetectorSelect's private-detectors query
        rest.get('/api/user_detectors', (_req, res, ctx) =>
          res(ctx.json([trainedDetectorPayload]))
        ),
        // /api/public_detectors is hit by two callers in this flow:
        //   1. AutoAnnotateModal - fetches the default open-set template
        //      (filter=isDefaultOpenSetTemplate). When this is missing,
        //      the modal hides the Annotation method dropdown and forces
        //      existing-detector mode; tests in this block want the toggle
        //      visible so they can drive both modes, so we return it.
        //   2. DetectorSelect - fetches public detectors to merge into its
        //      dropdown options.
        // Return the default template either way so the toggle renders; the
        // trained-detector picker option list still contains our seeded
        // payload from /api/user_detectors above.
        rest.get('/api/public_detectors', (_req, res, ctx) =>
          res(ctx.json({ networks: [defaultTemplateDetector] }))
        ),
        // byId query for the trained detector
        rest.get('/api/detector/:detectorId', (req, res, ctx) => {
          if (req.params.detectorId === TRAINED_DETECTOR_ID) {
            return res(ctx.json({ detector: trainedDetectorPayload }));
          }

          return res(ctx.json({ detector: null }));
        })
      );
    };

    /** Switch the Annotation Method dropdown to "Existing detector". */
    const selectExistingDetectorMethod = async (): Promise<void> => {
      const methodSelect = screen
        .getByTestId('annotation-method-select')
        .querySelector('.ant-select-content') as HTMLElement;
      fireEvent.mouseDown(methodSelect);
      await waitFor(() => {
        expect(screen.getByText('Existing detector')).toBeInTheDocument();
      });
      fireEvent.click(screen.getByText('Existing detector'));
    };

    /** Open the reused DetectorSelect dropdown inside the trained mode. */
    const openTrainedDetectorPicker = (): void => {
      const trigger = screen
        .getByTestId('trained-detector-select')
        .querySelector('.ant-select-content') as HTMLElement;
      fireEvent.mouseDown(trigger);
    };

    it('renders the Annotation method dropdown with both options', async () => {
      useTrainedDetectorEnvironment();
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(
          screen.getByTestId('annotation-method-toggle')
        ).toBeInTheDocument();
      });

      // Dropdown is closed by default - the selected value shows in the
      // combobox button. Default mode is Text prompts.
      const methodSelect = screen
        .getByTestId('annotation-method-select')
        .querySelector('.ant-select-content') as HTMLElement;
      expect(methodSelect.textContent).toContain('Text prompts');

      fireEvent.mouseDown(methodSelect);
      await waitFor(() => {
        expect(screen.getByText('Existing detector')).toBeInTheDocument();
      });
    });

    it('hides the typed-prompt input and renders the class picker after picking a trained detector', async () => {
      useTrainedDetectorEnvironment();
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      // Text prompts mode: "Add Labels" typed-prompt input visible
      await waitFor(() => {
        expect(screen.getByText('Add Labels')).toBeInTheDocument();
      });

      await selectExistingDetectorMethod();

      // Typed prompt input is gone
      await waitFor(() => {
        expect(screen.queryByText('Add Labels')).not.toBeInTheDocument();
      });

      // Picker is rendered; pick the trained detector
      await waitFor(() => {
        expect(
          screen.getByTestId('trained-detector-select')
        ).toBeInTheDocument();
      });

      openTrainedDetectorPicker();

      await waitFor(() => {
        expect(screen.getByText('My Trained DETECT')).toBeInTheDocument();
      });
      fireEvent.click(screen.getByText('My Trained DETECT'));

      // Detector Classes panel shows with the detector's classes
      await waitFor(() => {
        expect(
          screen.getByTestId('detector-classes-picker')
        ).toBeInTheDocument();
      });
      const picker = screen.getByTestId('detector-classes-picker');
      expect(
        within(picker).getByText('Detector Labels (2)')
      ).toBeInTheDocument();
      expect(within(picker).getByText('cat')).toBeInTheDocument();
      expect(within(picker).getByText('dog')).toBeInTheDocument();
    });

    it('seeds promptLabels from the trained detector classes, enabling the Finalize Labels button without typing', async () => {
      useTrainedDetectorEnvironment();
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(
          screen.getByTestId('annotation-method-toggle')
        ).toBeInTheDocument();
      });

      // CTA disabled before picking detector
      expect(
        screen.getByRole('button', { name: 'Finalize Labels' })
      ).toBeDisabled();

      // Switch mode + pick detector
      await selectExistingDetectorMethod();
      await waitFor(() => {
        expect(
          screen.getByTestId('trained-detector-select')
        ).toBeInTheDocument();
      });
      openTrainedDetectorPicker();
      await waitFor(() => {
        expect(screen.getByText('My Trained DETECT')).toBeInTheDocument();
      });
      fireEvent.click(screen.getByText('My Trained DETECT'));

      // CTA enabled because promptLabels seeded from outputToHumanLabel
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: 'Finalize Labels' })
        ).not.toBeDisabled();
      });
    });

    it('submits with detectorId=trainedDetectorId and textLabels=[] when using an existing detector', async () => {
      /**
       * Use a trained detector with a SINGLE class that fuzzy-matches the
       * existing dataset label 'Cat', so the Step 2 LabelMapping auto-maps it
       * and we can advance straight to submit without manual mapping clicks.
       */
      const SINGLE_CLASS_DETECTOR_ID = 'trained-det-single-class';
      const singleClassPayload = {
        _id: SINGLE_CLASS_DETECTOR_ID,
        humanName: 'Single Class Cat Detector',
        detectorType: 'single_shot_detector',
        state: 'trained',
        outputToHumanLabel: ['Cat'],
      };
      server.use(
        rest.get('/api/user_detectors', (_req, res, ctx) =>
          res(ctx.json([singleClassPayload]))
        ),
        rest.get('/api/public_detectors', (_req, res, ctx) =>
          res(ctx.json({ networks: [defaultTemplateDetector] }))
        ),
        rest.get('/api/detector/:detectorId', (req, res, ctx) => {
          if (req.params.detectorId === SINGLE_CLASS_DETECTOR_ID) {
            return res(ctx.json({ detector: singleClassPayload }));
          }

          return res(ctx.json({ detector: null }));
        })
      );

      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(
          screen.getByTestId('annotation-method-toggle')
        ).toBeInTheDocument();
      });

      await selectExistingDetectorMethod();
      await waitFor(() => {
        expect(
          screen.getByTestId('trained-detector-select')
        ).toBeInTheDocument();
      });
      openTrainedDetectorPicker();
      await waitFor(() => {
        expect(
          screen.getByText('Single Class Cat Detector')
        ).toBeInTheDocument();
      });
      fireEvent.click(screen.getByText('Single Class Cat Detector'));

      // Advance to Step 2
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: 'Finalize Labels' })
        ).not.toBeDisabled();
      });
      fireEvent.click(screen.getByRole('button', { name: 'Finalize Labels' }));

      // 'Cat' fuzzy-maps to dataset label 'Cat' on mount → Save enables
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        ).not.toBeDisabled();
      });

      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        );
      });

      await waitFor(() => {
        expect(classifyAndSaveAsyncMock).toHaveBeenCalled();
      });

      const callArgs = classifyAndSaveAsyncMock.mock.calls[0][0];
      expect(callArgs.detectorId).toBe(SINGLE_CLASS_DETECTOR_ID);
      expect(callArgs.textLabels).toEqual([]);
    });

    it('swaps the modal info text when switching to existing-detector mode', async () => {
      useTrainedDetectorEnvironment();
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      // Default (text prompts) copy describes typing what to annotate.
      await waitFor(() => {
        expect(
          screen.getByText(/by describing what you'd like to annotate/)
        ).toBeInTheDocument();
      });

      await waitFor(() => {
        expect(
          screen.getByTestId('annotation-method-toggle')
        ).toBeInTheDocument();
      });
      await selectExistingDetectorMethod();

      await waitFor(() => {
        expect(
          screen.getByText(/running an existing detector over your images/)
        ).toBeInTheDocument();
      });
      expect(
        screen.queryByText(/by describing what you'd like to annotate/)
      ).not.toBeInTheDocument();
    });
  });

  // ── Few-shot annotation method ────────────────────────────────────────────

  describe('few-shot annotation method', () => {
    const FEW_SHOT_DETECTOR_ID = 'few-shot-id';
    const fewShotAnnotatedImage = {
      _id: 'fs-img-1',
      createdAt: '2024-01-01T00:00:00.000Z',
      image: { file: { url: '/media/im/fs1.jpg' }, originalName: 'fs1.jpg' },
      annotations: [
        {
          label: { humanName: 'Cat' },
          boundingBox: { top: 0.1, left: 0.1, width: 0.3, height: 0.3 },
        },
      ],
    };

    const useFewShotEnvironment = (): void => {
      server.use(
        // "Use N recommended" picks references server-side; return the one
        // annotated image as the recommended set. Registered before the
        // less-specific dataset handler below.
        rest.get(
          '/api/datasets/:datasetId/recommended-references',
          (_req, res, ctx) =>
            res(ctx.json({ annotatedImages: [fewShotAnnotatedImage] }))
        ),
        // Both the modal's target-image query and the few-shot annotatedOnly
        // query hit this; returning an annotated (labeled) image satisfies both.
        rest.get('/api/datasets/:datasetId', (_req, res, ctx) =>
          res(
            ctx.json({
              dataset: { annotatedImages: [fewShotAnnotatedImage] },
              imageCount: 1,
            })
          )
        ),
        // The reference picker fetches image bytes from the media URL.
        rest.get('/media/im/:file', (_req, res, ctx) =>
          res(ctx.set('Content-Type', 'image/jpeg'), ctx.body('x'))
        )
      );
    };

    const selectFewShotMethod = async (): Promise<void> => {
      const methodSelect = screen
        .getByTestId('annotation-method-select')
        .querySelector('.ant-select-content') as HTMLElement;
      fireEvent.mouseDown(methodSelect);
      await waitFor(() => {
        expect(screen.getByText('Annotated examples')).toBeInTheDocument();
      });
      fireEvent.click(screen.getByText('Annotated examples'));
    };

    it('renders the reference picker and no separate Example labels picker after selecting Annotated examples', async () => {
      useFewShotEnvironment();
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(
          screen.getByTestId('annotation-method-toggle')
        ).toBeInTheDocument();
      });

      await selectFewShotMethod();

      await waitFor(() => {
        expect(screen.getByTestId('few-shot-source')).toBeInTheDocument();
      });
      expect(screen.getByTestId('reference-image-picker')).toBeInTheDocument();
      // Label selection is consolidated into the threshold sidebar, so there is
      // no separate Example labels picker in few-shot mode.
      expect(
        screen.queryByTestId('detector-classes-picker')
      ).not.toBeInTheDocument();
      // Every label starts excluded, but the picker is available so the user
      // can widen the target set to already-annotated images.
      expect(screen.getByText('Excluded Labels')).toBeInTheDocument();
      // The dataset's annotated image shows up as a selectable reference tile.
      await waitFor(() => {
        expect(
          screen.getByTestId('reference-image-fs-img-1')
        ).toBeInTheDocument();
      });
    });

    it('starts on the reference pick step until the user picks a set', async () => {
      useFewShotEnvironment();
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(
          screen.getByTestId('annotation-method-toggle')
        ).toBeInTheDocument();
      });

      await selectFewShotMethod();

      // The pick step occupies the center; recommended action is offered.
      await waitFor(() => {
        expect(screen.getByTestId('few-shot-pick-stage')).toBeInTheDocument();
      });
      expect(
        screen.getByTestId('few-shot-use-recommended')
      ).toBeInTheDocument();

      await waitFor(() => {
        expect(
          screen.getByTestId('few-shot-use-recommended')
        ).not.toBeDisabled();
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId('few-shot-use-recommended'));
      });

      // Once a set is chosen the pick step gives way to the preview.
      await waitFor(() => {
        expect(
          screen.queryByTestId('few-shot-pick-stage')
        ).not.toBeInTheDocument();
      });
    });

    it('caps the recommended count at the number of annotated images', async () => {
      // The dataset env exposes a single annotated image, so the recommend
      // action should offer 1, not the default ceiling of 10.
      useFewShotEnvironment();
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(
          screen.getByTestId('annotation-method-toggle')
        ).toBeInTheDocument();
      });

      await selectFewShotMethod();

      await waitFor(() => {
        expect(
          screen.getByTestId('few-shot-use-recommended')
        ).toHaveTextContent('Use 1 recommended');
      });
    });

    it('excludes every dataset label in few-shot regardless of the reference selection', async () => {
      // Two labels so "omit only the reference's labels" (old, brittle) and
      // "omit all labels" (new, stable) are distinguishable. The reference image
      // carries only Cat; the target set must still exclude both labels so the
      // image count doesn't lurch as references are picked.
      (NewStudioProvider.useNewStudioContext as jest.Mock).mockReturnValue({
        labels: [
          mockDatasetLabel,
          { _id: 'label-id-2', humanName: 'Dog', color: '#00ff00' },
        ],
        detector: null,
        hardInvalidateDatasets: mockHardInvalidateDatasets,
      });

      useFewShotEnvironment();
      // Only the modal's target-image query carries desiredLabelsToOmit; the
      // few-shot picker's own pool queries hit the same route without it, so
      // record only the requests that actually carry the field.
      let lastOmitted: string[] | null = null;
      server.use(
        rest.get('/api/datasets/:datasetId', (req, res, ctx) => {
          const filtersParam = req.url.searchParams.get('filters');
          if (filtersParam) {
            try {
              const omitted = JSON.parse(filtersParam).desiredLabelsToOmit;
              if (omitted) {
                lastOmitted = omitted;
              }
            } catch {
              // ignore unparseable filters
            }
          }

          return res(
            ctx.json({
              dataset: { annotatedImages: [fewShotAnnotatedImage] },
              imageCount: 1,
            })
          );
        })
      );

      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(
          screen.getByTestId('annotation-method-toggle')
        ).toBeInTheDocument();
      });

      await selectFewShotMethod();

      await waitFor(() => {
        expect(
          screen.getByTestId('few-shot-use-recommended')
        ).not.toBeDisabled();
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId('few-shot-use-recommended'));
      });

      // Both labels stay excluded after picking a Cat-only reference set.
      await waitFor(() => {
        expect(lastOmitted && [...lastOmitted].sort()).toEqual([
          'label-id-1',
          'label-id-2',
        ]);
      });
    });

    it('lets few-shot widen the target set to already-annotated images via Include All', async () => {
      useFewShotEnvironment();
      let lastOmitted: string[] | null = null;
      server.use(
        rest.get('/api/datasets/:datasetId', (req, res, ctx) => {
          const filtersParam = req.url.searchParams.get('filters');
          if (filtersParam) {
            try {
              const { desiredLabelsToOmit } = JSON.parse(filtersParam);
              if (desiredLabelsToOmit) {
                lastOmitted = desiredLabelsToOmit;
              }
            } catch {
              // ignore unparseable filters
            }
          }

          return res(
            ctx.json({
              dataset: { annotatedImages: [fewShotAnnotatedImage] },
              imageCount: 1,
            })
          );
        })
      );

      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(
          screen.getByTestId('annotation-method-toggle')
        ).toBeInTheDocument();
      });

      await selectFewShotMethod();

      await waitFor(() => {
        expect(screen.getByText('Include All')).toBeInTheDocument();
      });
      await act(async () => {
        fireEvent.click(screen.getByText('Include All'));
      });

      // Nothing excluded means the already-annotated images are annotatable.
      await waitFor(() => {
        expect(lastOmitted).toEqual([]);
      });
    });

    it('keeps the preview when leaving few-shot and returning, instead of re-gating on the picker', async () => {
      useFewShotEnvironment();
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(
          screen.getByTestId('annotation-method-toggle')
        ).toBeInTheDocument();
      });

      await selectFewShotMethod();

      // Pick a set to leave the gate and start the preview.
      await waitFor(() => {
        expect(
          screen.getByTestId('few-shot-use-recommended')
        ).not.toBeDisabled();
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId('few-shot-use-recommended'));
      });
      await waitFor(() => {
        expect(
          screen.queryByTestId('few-shot-pick-stage')
        ).not.toBeInTheDocument();
      });

      // Explore another method, then come back to few-shot.
      const switchMethodTo = async (label: string): Promise<void> => {
        const methodSelect = screen
          .getByTestId('annotation-method-select')
          .querySelector('.ant-select-content') as HTMLElement;
        fireEvent.mouseDown(methodSelect);
        await waitFor(() => {
          expect(screen.getByText(label)).toBeInTheDocument();
        });
        fireEvent.click(screen.getByText(label));
      };

      await switchMethodTo('Text prompts');
      await selectFewShotMethod();

      // The progress persists: we land back on the preview, not the picker.
      await waitFor(() => {
        expect(screen.getByTestId('annotation-method-toggle')).toBeVisible();
      });
      expect(
        screen.queryByTestId('few-shot-pick-stage')
      ).not.toBeInTheDocument();
    });

    it('submits with the few-shot detector, empty textLabels, and reference annotations', async () => {
      useFewShotEnvironment();
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(
          screen.getByTestId('annotation-method-toggle')
        ).toBeInTheDocument();
      });

      await selectFewShotMethod();

      // References are gated behind an explicit pick: take the recommended set
      // to leave the pick step and start the preview.
      await waitFor(() => {
        expect(
          screen.getByTestId('few-shot-use-recommended')
        ).not.toBeDisabled();
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId('few-shot-use-recommended'));
      });

      // All reference labels default to active in the threshold sidebar
      // ('Cat'), enabling Finalize without any extra label selection.
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: 'Finalize Labels' })
        ).not.toBeDisabled();
      });
      fireEvent.click(screen.getByRole('button', { name: 'Finalize Labels' }));

      // 'Cat' fuzzy-maps to the dataset label 'Cat' on mount → Save enables.
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        ).not.toBeDisabled();
      });

      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        );
      });

      await waitFor(() => {
        expect(classifyAndSaveAsyncMock).toHaveBeenCalled();
      });

      const callArgs = classifyAndSaveAsyncMock.mock.calls[0][0];
      expect(callArgs.detectorId).toBe(FEW_SHOT_DETECTOR_ID);
      expect(callArgs.textLabels).toEqual([]);
      expect(callArgs.referenceAnnotations.length).toBeGreaterThan(0);
      expect(callArgs.referenceAnnotations[0].text).toBe('Cat');
      // References are sent by id (materialized server-side), not as bytes.
      expect(callArgs.referenceAnnotatedImageIds).toContain('fs-img-1');
      expect(callArgs.referenceImages).toBeUndefined();
    });

    it('swaps the modal info text when switching to few-shot mode', async () => {
      useFewShotEnvironment();
      renderWithQueryClient(<AutoAnnotateModal {...defaultProps} />);

      await waitFor(() => {
        expect(
          screen.getByTestId('annotation-method-toggle')
        ).toBeInTheDocument();
      });

      await selectFewShotMethod();

      await waitFor(() => {
        expect(
          screen.getByText(/the model finds the same objects/)
        ).toBeInTheDocument();
      });
      expect(
        screen.queryByText(/by describing what you'd like to annotate/)
      ).not.toBeInTheDocument();
    });
  });

  // ── Step persistence when dataset labels change ───────────────────────────

  describe('step persistence when dataset labels change', () => {
    it('stays on step 2 when the dataset gains a label while the modal is open', async () => {
      const { rerender } = renderWithQueryClient(
        <AutoAnnotateModal {...defaultProps} />
      );

      await waitFor(() => {
        expect(screen.getByText('Add Labels')).toBeInTheDocument();
      });

      await setLabel('person');
      fireEvent.click(screen.getByRole('button', { name: 'Finalize Labels' }));

      await waitFor(() => {
        expect(
          screen.getByText('Step 2 - Save Annotations')
        ).toBeInTheDocument();
      });

      // Simulate a window-focus refetch landing while a save is in progress:
      // the dataset gains a new label, so useNewStudioContext returns a larger
      // labels array on the next render.
      (NewStudioProvider.useNewStudioContext as jest.Mock).mockReturnValue({
        labels: [
          mockDatasetLabel,
          { _id: 'label-id-2', humanName: 'Dog', color: '#00ff00' },
        ],
        detector: null,
        hardInvalidateDatasets: mockHardInvalidateDatasets,
      });

      rerender(
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <AutoAnnotateModal {...defaultProps} visible={true} />
        </QueryClientProvider>
      );

      // The modal must remain on step 2 — the label-set change must not reset it.
      await waitFor(() => {
        expect(
          screen.getByText('Step 2 - Save Annotations')
        ).toBeInTheDocument();
      });
      expect(screen.queryByText('Add Labels')).not.toBeInTheDocument();
    });
  });

  // ── Image count stability during save ─────────────────────────────────────

  describe('image count stability during save', () => {
    it('keeps the image count fixed when the dataset gains a label mid-save', async () => {
      // The dataset query returns a count that depends on how many labels are
      // excluded: excluding the just-created auto-annotate label would drop
      // freshly-annotated images out of the count. A window-focus refetch must
      // not let that happen while a save is running.
      const COUNT_WITH_ORIGINAL_LABELS = 20;
      const COUNT_AFTER_NEW_LABEL_EXCLUDED = 5;
      const GREW_LABEL_SET_SIZE = 2;

      server.use(
        rest.get('/api/datasets/:datasetId', (req, res, ctx) => {
          const filtersParam = req.url.searchParams.get('filters');
          let omittedLabelCount = 0;
          if (filtersParam) {
            try {
              omittedLabelCount =
                JSON.parse(filtersParam).desiredLabelsToOmit?.length ?? 0;
            } catch {
              omittedLabelCount = 0;
            }
          }

          const imageCount =
            omittedLabelCount >= GREW_LABEL_SET_SIZE
              ? COUNT_AFTER_NEW_LABEL_EXCLUDED
              : COUNT_WITH_ORIGINAL_LABELS;

          return res(
            ctx.json({
              dataset: {
                annotatedImages: [makeAnnotatedImage('img-1', 'test.jpg')],
              },
              imageCount,
            })
          );
        })
      );

      // classifyAndSave never resolves, so the save stays in progress.
      classifyAndSaveAsyncMock.mockImplementation(() => new Promise(() => {}));

      const { rerender } = renderWithQueryClient(
        <AutoAnnotateModal {...defaultProps} />
      );

      await waitFor(() => {
        expect(screen.getByText('Add Labels')).toBeInTheDocument();
      });

      await setLabel('Cat');
      fireEvent.click(screen.getByRole('button', { name: 'Finalize Labels' }));

      await waitFor(() => {
        expect(
          screen.getByText('Step 2 - Save Annotations')
        ).toBeInTheDocument();
      });
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: /Start annotating.*images/ })
        ).not.toBeDisabled();
      });

      // Begin processing — classify never resolves, so isProcessing stays true.
      fireEvent.click(
        screen.getByRole('button', { name: /Start annotating.*images/ })
      );
      await waitFor(() => {
        expect(
          screen.getByText(/Processing 0 of 20 images/)
        ).toBeInTheDocument();
      });

      // Simulate a window-focus refetch landing mid-save: the dataset gains the
      // newly-created auto-annotate label, so the context's label set grows.
      (NewStudioProvider.useNewStudioContext as jest.Mock).mockReturnValue({
        labels: [
          mockDatasetLabel,
          { _id: 'label-id-2', humanName: 'Dog', color: '#00ff00' },
        ],
        detector: null,
        hardInvalidateDatasets: mockHardInvalidateDatasets,
      });

      rerender(
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <AutoAnnotateModal {...defaultProps} visible={true} />
        </QueryClientProvider>
      );

      // The count must stay at 20: the mid-save label change must not widen the
      // labels-to-omit filter and drop the just-annotated images from the count.
      await waitFor(() => {
        expect(
          screen.getByText(/Processing 0 of 20 images/)
        ).toBeInTheDocument();
      });
      expect(
        screen.queryByText(/Processing 0 of 5 images/)
      ).not.toBeInTheDocument();
    });
  });
});
