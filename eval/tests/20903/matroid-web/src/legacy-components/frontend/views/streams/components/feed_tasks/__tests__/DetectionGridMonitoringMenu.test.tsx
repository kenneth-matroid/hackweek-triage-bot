import React from 'react';
import { render, screen, within, fireEvent, act } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import DetectionGridMonitoringMenu from '@matroid/matroid-web/src/legacy-components/frontend/views/streams/components/feed_tasks/DetectionGridMonitoringMenu';
import {
  getLabelIndexKey,
  getMonitoringLabelKey,
} from '@matroid/matroid-web/src/legacy-components/frontend/helpers/monitoring_helpers.js';
import { ConfidenceRange } from '@matroid/matroid-web/src/legacy-components/frontend/views/streams/components/feed_tasks/prediction_sidebar_helpers';

const fullRange = (): ConfidenceRange => [0, 1];

// The grid (non-dashboard) menu nests the label panel inside a collapsed
// "Show detections from monitorings" submenu, so tests have to open it first.
const openMonitoringsMenu = (user: UserEvent) =>
  user.click(screen.getByText('Show detections from monitorings'));

// antd applies extra Checkbox props (incl. data-testid) to the inner <input>.
const rowCheckbox = (toggleTestId: string): HTMLInputElement =>
  screen.getByTestId(toggleTestId) as HTMLInputElement;

// rc-slider moves a handle off the legacy `keyCode`, which userEvent no longer
// sends - so nudging a handle needs a raw keyDown.
const ARROW_RIGHT_KEY_CODE = 39;
const nudgeHandleRight = (slider: HTMLElement, handleIndex: number) => {
  const handle = within(slider).getAllByRole('slider')[handleIndex];
  fireEvent.keyDown(handle, {
    key: 'ArrowRight',
    keyCode: ARROW_RIGHT_KEY_CODE,
  });
};

/* eslint-disable no-magic-numbers */
const detectorId = 'rangeNetwork';
const taskId = 'rangeTask';
const pushDetectorId = 'rangePushNetwork';
const pushTaskId = 'rangePushTask';

const baseProps = {
  getValidCheckedKeys: () => [],
  updateCheckedKeys: () => {},
  onLabelCheck: () => {},
  detectedDetectorLabels: {},
  checkedKeysInitialized: true,
  detectors: {
    [detectorId]: {
      _id: detectorId,
      detectorType: 'general',
      humanName: 'Range Detector',
      color: 'red',
    },
    [pushDetectorId]: {
      _id: pushDetectorId,
      detectorType: 'general',
      humanName: 'Push Detector',
      color: 'blue',
    },
  },
  taskObjs: {
    [taskId]: {
      taskType: 'detecting',
      name: 'range task',
      detection: {
        network: { _id: detectorId },
        classesToDetect: [0, 1],
        thresholds: [0.5, 0.5],
        labelNamesToDetect: ['cat', 'dog'],
      },
      feed: { url: 'url' },
    },
    // A push-stream task's only active label is the synthetic -1
    // ("No Detection") row - it should never get a slider.
    [pushTaskId]: {
      taskType: 'detecting',
      name: 'push task',
      detection: {
        network: { _id: pushDetectorId },
        classesToDetect: [0],
        thresholds: [1],
        labelNamesToDetect: ['widget'],
      },
      feed: { url: 'api_image_push/some-push-url' },
    },
  },
  stream: { url: 'url' },
};
/* eslint-enable no-magic-numbers */

const rangeHandlerProps = {
  getRange: fullRange,
  setRange: () => {},
};

const detectorKey = getMonitoringLabelKey(detectorId, taskId);
const pushDetectorKey = getMonitoringLabelKey(pushDetectorId, pushTaskId);
const catKey = getLabelIndexKey(detectorKey, 0);
const dogKey = getLabelIndexKey(detectorKey, 1);
const noDetectionKey = getLabelIndexKey(pushDetectorKey, -1);

/** Props for a menu whose checked state is exactly `checkedKeys`. */
const checkedProps = (checkedKeys: string[]) => ({
  checkedKeys,
  getValidCheckedKeys: () => checkedKeys,
});

const lastCheckCall = (onLabelCheck: jest.Mock) =>
  onLabelCheck.mock.calls[onLabelCheck.mock.calls.length - 1];

describe('<DetectionGridMonitoringMenu />', function () {
  it('should render correctly', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <DetectionGridMonitoringMenu {...baseProps} {...rangeHandlerProps} />
    );
    // antd's Menu records its item keys in a post-mount update; flush it so the
    // snapshot comes from a settled tree.
    await act(async () => {});

    await openMonitoringsMenu(user);

    expect(container).toMatchSnapshot();
  });

  it('shows the initializing row until checked keys are initialized', async () => {
    const user = userEvent.setup();
    render(
      <DetectionGridMonitoringMenu
        {...baseProps}
        checkedKeysInitialized={false}
      />
    );
    await openMonitoringsMenu(user);

    expect(
      screen.getByText('Initializing monitoring labels...')
    ).toBeInTheDocument();
  });

  it('dims only the rows whose labels have no detections yet', async () => {
    const user = userEvent.setup();
    render(
      <DetectionGridMonitoringMenu
        {...baseProps}
        detectedDetectorLabels={{ [detectorKey]: new Set([0]) }}
      />
    );
    await openMonitoringsMenu(user);

    const rowFor = (toggleTestId: string) =>
      rowCheckbox(toggleTestId).closest('.detection-grid-monitoring-menu__row');
    const dimmedClass = 'detection-grid-monitoring-menu__row--dimmed';

    expect(rowFor(`grid-label-${catKey}-toggle`)).not.toHaveClass(dimmedClass);
    expect(rowFor(`grid-label-${dogKey}-toggle`)).toHaveClass(dimmedClass);
    // The detector row stays undimmed while any of its labels has detections.
    expect(rowFor(`grid-detector-${detectorKey}-toggle`)).not.toHaveClass(
      dimmedClass
    );
    expect(rowFor(`grid-detector-${pushDetectorKey}-toggle`)).toHaveClass(
      dimmedClass
    );
  });
});

describe('<DetectionGridMonitoringMenu /> label visibility checkboxes', function () {
  it('checking an unchecked label reports the leaf keys plus the now fully-checked detector parent', async () => {
    const user = userEvent.setup();
    const onLabelCheck = jest.fn();
    render(
      <DetectionGridMonitoringMenu
        {...baseProps}
        {...checkedProps([catKey])}
        onLabelCheck={onLabelCheck}
      />
    );
    await openMonitoringsMenu(user);

    await user.click(rowCheckbox(`grid-label-${dogKey}-toggle`));

    const [keys, info] = lastCheckCall(onLabelCheck);
    expect([...keys].sort()).toEqual([catKey, dogKey, detectorKey].sort());
    expect(info).toEqual({ node: { key: dogKey } });
  });

  it('unchecking the only checked label reports an empty selection', async () => {
    const user = userEvent.setup();
    const onLabelCheck = jest.fn();
    render(
      <DetectionGridMonitoringMenu
        {...baseProps}
        {...checkedProps([catKey])}
        onLabelCheck={onLabelCheck}
      />
    );
    await openMonitoringsMenu(user);

    await user.click(rowCheckbox(`grid-label-${catKey}-toggle`));

    expect(lastCheckCall(onLabelCheck)).toEqual([
      [],
      { node: { key: catKey } },
    ]);
  });

  it('a partially-checked detector shows an indeterminate checkbox, and checking it checks the remaining labels', async () => {
    const user = userEvent.setup();
    const onLabelCheck = jest.fn();
    render(
      <DetectionGridMonitoringMenu
        {...baseProps}
        {...checkedProps([catKey])}
        onLabelCheck={onLabelCheck}
      />
    );
    await openMonitoringsMenu(user);

    expect(
      rowCheckbox(`grid-detector-${detectorKey}-toggle`)
        .closest('label')
        ?.querySelector('.ant-checkbox-indeterminate')
    ).not.toBeNull();

    await user.click(rowCheckbox(`grid-detector-${detectorKey}-toggle`));

    const [keys, info] = lastCheckCall(onLabelCheck);
    expect([...keys].sort()).toEqual([catKey, dogKey, detectorKey].sort());
    expect(info).toEqual({ node: { key: detectorKey } });
  });

  it('unchecking a fully-checked detector clears all of its labels', async () => {
    const user = userEvent.setup();
    const onLabelCheck = jest.fn();
    render(
      <DetectionGridMonitoringMenu
        {...baseProps}
        {...checkedProps([catKey, dogKey])}
        onLabelCheck={onLabelCheck}
      />
    );
    await openMonitoringsMenu(user);

    expect(rowCheckbox(`grid-detector-${detectorKey}-toggle`).checked).toBe(
      true
    );

    await user.click(rowCheckbox(`grid-detector-${detectorKey}-toggle`));

    expect(lastCheckCall(onLabelCheck)).toEqual([
      [],
      { node: { key: detectorKey } },
    ]);
  });

  it('tolerates detector parent keys in checkedKeys (dashboard "check all") and still reports leaf-derived state', async () => {
    const user = userEvent.setup();
    const onLabelCheck = jest.fn();
    render(
      <DetectionGridMonitoringMenu
        {...baseProps}
        {...checkedProps([detectorKey, catKey, dogKey])}
        onLabelCheck={onLabelCheck}
      />
    );
    await openMonitoringsMenu(user);

    expect(rowCheckbox(`grid-label-${catKey}-toggle`).checked).toBe(true);
    expect(rowCheckbox(`grid-label-${dogKey}-toggle`).checked).toBe(true);

    await user.click(rowCheckbox(`grid-label-${catKey}-toggle`));

    expect(lastCheckCall(onLabelCheck)).toEqual([
      [dogKey],
      { node: { key: catKey } },
    ]);
  });
});

describe('<DetectionGridMonitoringMenu /> label ordering', function () {
  const orderedLabelIds = () =>
    screen
      .getAllByTestId(/^grid-label-.*-toggle$/)
      .map((toggle) => toggle.getAttribute('data-testid'));

  it('lists labels with detections first, alphabetical within each group', async () => {
    const user = userEvent.setup();
    /* eslint-disable no-magic-numbers */
    const antKey = getLabelIndexKey(detectorKey, 2);
    const props = {
      ...baseProps,
      taskObjs: {
        [taskId]: {
          ...baseProps.taskObjs[taskId],
          detection: {
            ...baseProps.taskObjs[taskId].detection,
            classesToDetect: [0, 1, 2],
            thresholds: [0.5, 0.5, 0.5],
            labelNamesToDetect: ['cat', 'dog', 'ant'],
          },
        },
      },
    };
    /* eslint-enable no-magic-numbers */
    render(
      <DetectionGridMonitoringMenu
        {...props}
        detectedDetectorLabels={{ [detectorKey]: new Set([1]) }}
      />
    );
    await openMonitoringsMenu(user);

    expect(orderedLabelIds()).toEqual([
      `grid-label-${dogKey}-toggle`,
      `grid-label-${antKey}-toggle`,
      `grid-label-${catKey}-toggle`,
    ]);
  });
});

describe('<DetectionGridMonitoringMenu /> label naming', function () {
  const labelRowTitles = () =>
    screen
      .getAllByTestId(/^grid-label-.*-toggle$/)
      .map(
        (toggle) =>
          toggle
            .closest('.detection-grid-monitoring-menu__row')
            ?.querySelector('.detection-grid-monitoring-menu__row-title')
            ?.textContent
      );

  /** A menu showing only the `taskId` task, with `detection` overrides applied. */
  const singleTaskProps = (detection: Record<string, unknown>) => ({
    ...baseProps,
    taskObjs: {
      [taskId]: {
        ...baseProps.taskObjs[taskId],
        detection: { ...baseProps.taskObjs[taskId].detection, ...detection },
      },
    },
  });

  it('names labels by class index, not by position in labelNamesToDetect', async () => {
    const user = userEvent.setup();
    // Default-indexed monitorings prepend the synthetic -1 class, which shifts
    // every name out of position relative to its class index.
    /* eslint-disable no-magic-numbers */
    render(
      <DetectionGridMonitoringMenu
        {...singleTaskProps({
          classesToDetect: ['-1', '0', '1'],
          thresholds: [0.5, 0.5, 0.5],
          labelNamesToDetect: ['unknown object', 'cat', 'dog'],
        })}
      />
    );
    /* eslint-enable no-magic-numbers */
    await openMonitoringsMenu(user);

    expect(labelRowTitles()).toEqual(['cat', 'dog']);
  });

  it('falls back to the detector outputs for a detected index the monitoring never stored', async () => {
    const user = userEvent.setup();
    /* eslint-disable no-magic-numbers */
    const props = singleTaskProps({});
    render(
      <DetectionGridMonitoringMenu
        {...props}
        detectedDetectorLabels={{ [detectorKey]: new Set([0, 2]) }}
        detectors={{
          ...props.detectors,
          [detectorId]: {
            ...props.detectors[detectorId],
            outputToHumanLabel: ['cat', 'dog', 'ant'],
          },
        }}
      />
    );
    /* eslint-enable no-magic-numbers */
    await openMonitoringsMenu(user);

    expect(labelRowTitles()).toEqual(['ant', 'cat', 'dog']);
  });

  it('renders a placeholder instead of crashing on an index no source can name', async () => {
    const user = userEvent.setup();
    // Two same-state rows are what force the title comparator to run.
    /* eslint-disable no-magic-numbers */
    render(
      <DetectionGridMonitoringMenu
        {...singleTaskProps({})}
        detectedDetectorLabels={{ [detectorKey]: new Set([0, 7]) }}
      />
    );
    /* eslint-enable no-magic-numbers */
    await openMonitoringsMenu(user);

    expect(labelRowTitles()).toEqual(['cat', 'Label 7', 'dog']);
  });
});

describe('<DetectionGridMonitoringMenu /> label search', function () {
  it('filters label rows and hides sections with no matches', async () => {
    const user = userEvent.setup();
    render(<DetectionGridMonitoringMenu {...baseProps} />);
    await openMonitoringsMenu(user);

    await user.type(screen.getByTestId('grid-monitoring-label-search'), 'cat');

    expect(
      screen.getByTestId(`grid-label-${catKey}-toggle`)
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId(`grid-label-${dogKey}-toggle`)
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId(`grid-detector-${pushDetectorKey}-toggle`)
    ).not.toBeInTheDocument();
  });

  it('a detector-title match keeps all of its labels visible', async () => {
    const user = userEvent.setup();
    render(<DetectionGridMonitoringMenu {...baseProps} />);
    await openMonitoringsMenu(user);

    await user.type(screen.getByTestId('grid-monitoring-label-search'), 'Push');

    expect(
      screen.getByTestId(`grid-label-${noDetectionKey}-toggle`)
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId(`grid-detector-${detectorKey}-toggle`)
    ).not.toBeInTheDocument();
  });

  it('shows an empty message when nothing matches', async () => {
    const user = userEvent.setup();
    render(<DetectionGridMonitoringMenu {...baseProps} />);
    await openMonitoringsMenu(user);

    await user.type(
      screen.getByTestId('grid-monitoring-label-search'),
      'zebra'
    );

    expect(screen.getByText('No labels match your search')).toBeInTheDocument();
  });

  it('is hidden on the dashboard, which has its own monitorings search', async () => {
    render(<DetectionGridMonitoringMenu {...baseProps} isDashboard />);
    await act(async () => {});

    // Dashboard mode renders the panel directly (no collapsed submenu).
    expect(
      screen.getByTestId(`grid-detector-${detectorKey}-toggle`)
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId('grid-monitoring-label-search')
    ).not.toBeInTheDocument();
  });
});

describe('<DetectionGridMonitoringMenu /> section collapsing', function () {
  it('streams-grid sections are expanded by default and collapse via the caret', async () => {
    const user = userEvent.setup();
    render(<DetectionGridMonitoringMenu {...baseProps} />);
    await openMonitoringsMenu(user);

    expect(
      screen.getByTestId(`grid-label-${catKey}-toggle`)
    ).toBeInTheDocument();

    await user.click(screen.getByTestId(`grid-detector-${detectorKey}-caret`));

    expect(
      screen.queryByTestId(`grid-label-${catKey}-toggle`)
    ).not.toBeInTheDocument();
  });

  it('dashboard sections are collapsed by default and expand via the caret', async () => {
    const user = userEvent.setup();
    render(<DetectionGridMonitoringMenu {...baseProps} isDashboard />);
    await act(async () => {});

    expect(
      screen.queryByTestId(`grid-label-${catKey}-toggle`)
    ).not.toBeInTheDocument();

    await user.click(screen.getByTestId(`grid-detector-${detectorKey}-caret`));

    expect(
      screen.getByTestId(`grid-label-${catKey}-toggle`)
    ).toBeInTheDocument();
  });

  it('a search forces matching sections open even when collapsed', async () => {
    const user = userEvent.setup();
    render(<DetectionGridMonitoringMenu {...baseProps} />);
    await openMonitoringsMenu(user);

    await user.click(screen.getByTestId(`grid-detector-${detectorKey}-caret`));
    expect(
      screen.queryByTestId(`grid-label-${catKey}-toggle`)
    ).not.toBeInTheDocument();

    await user.type(screen.getByTestId('grid-monitoring-label-search'), 'cat');

    expect(
      screen.getByTestId(`grid-label-${catKey}-toggle`)
    ).toBeInTheDocument();
  });
});

describe('<DetectionGridMonitoringMenu /> confidence range sliders', function () {
  it('renders a group range slider on the detector row when range handlers are provided, alongside the per-label slider', async () => {
    const user = userEvent.setup();
    render(
      <DetectionGridMonitoringMenu {...baseProps} {...rangeHandlerProps} />
    );
    await openMonitoringsMenu(user);

    expect(
      screen.getByTestId(`grid-detector-${detectorKey}-range`)
    ).toBeInTheDocument();
    expect(
      screen.getByTestId(`grid-label-${catKey}-range`)
    ).toBeInTheDocument();
    expect(
      screen.getByTestId(`grid-label-${dogKey}-range`)
    ).toBeInTheDocument();
  });

  it('renders no sliders and no readouts when range handlers are not provided (dashboard reuse)', async () => {
    const user = userEvent.setup();
    render(<DetectionGridMonitoringMenu {...baseProps} />);
    await openMonitoringsMenu(user);

    expect(screen.queryAllByRole('slider')).toHaveLength(0);
    expect(
      screen.queryByTestId(`grid-detector-${detectorKey}-range-values`)
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId(`grid-label-${catKey}-range-values`)
    ).not.toBeInTheDocument();
  });

  it('moving the detector group slider writes the range through to every child label key', async () => {
    const user = userEvent.setup();
    const setRange = jest.fn();
    render(
      <DetectionGridMonitoringMenu
        {...baseProps}
        getRange={fullRange}
        setRange={setRange}
      />
    );
    await openMonitoringsMenu(user);

    nudgeHandleRight(
      screen.getByTestId(`grid-detector-${detectorKey}-range`),
      0
    );

    expect(setRange).toHaveBeenCalledTimes(2);
    /* eslint-disable no-magic-numbers */
    expect(setRange).toHaveBeenCalledWith(`${detectorId}:cat`, [0.01, 1]);
    expect(setRange).toHaveBeenCalledWith(`${detectorId}:dog`, [0.01, 1]);
    /* eslint-enable no-magic-numbers */
  });

  /* eslint-disable no-magic-numbers */
  it('shows the envelope of the children ranges as the detector readout', async () => {
    const user = userEvent.setup();
    const childRanges: Record<string, ConfidenceRange> = {
      [`${detectorId}:cat`]: [0.5, 1],
      [`${detectorId}:dog`]: [0.2, 0.8],
    };
    const getRange = (key: string): ConfidenceRange =>
      childRanges[key] ?? fullRange();

    render(
      <DetectionGridMonitoringMenu
        {...baseProps}
        getRange={getRange}
        setRange={() => {}}
      />
    );
    await openMonitoringsMenu(user);

    expect(
      screen.getByTestId(`grid-detector-${detectorKey}-range-values`)
    ).toHaveTextContent('20%–100%');
  });

  it('keeps the readout visible at the full range', async () => {
    const user = userEvent.setup();
    render(
      <DetectionGridMonitoringMenu
        {...baseProps}
        getRange={fullRange}
        setRange={() => {}}
      />
    );
    await openMonitoringsMenu(user);

    expect(
      screen.getByTestId(`grid-detector-${detectorKey}-range-values`)
    ).toHaveTextContent('0%–100%');
  });

  it('shows a label row readout reflecting its effective (per-key or All-fallback) range', async () => {
    const user = userEvent.setup();
    render(
      <DetectionGridMonitoringMenu
        {...baseProps}
        {...rangeHandlerProps}
        getRange={(): ConfidenceRange => [0.5, 1]}
      />
    );
    await openMonitoringsMenu(user);

    expect(
      screen.getByTestId(`grid-label-${catKey}-range-values`)
    ).toHaveTextContent('50%–100%');
  });
  /* eslint-enable no-magic-numbers */

  it('renders no slider on the synthetic "-1" label row', async () => {
    const user = userEvent.setup();
    render(
      <DetectionGridMonitoringMenu {...baseProps} {...rangeHandlerProps} />
    );
    await openMonitoringsMenu(user);

    expect(screen.getByText('No Detection')).toBeInTheDocument();
    expect(
      within(
        screen
          .getByTestId(`grid-label-${noDetectionKey}-toggle`)
          .closest('.detection-grid-monitoring-menu__row') as HTMLElement
      ).queryAllByRole('slider')
    ).toHaveLength(0);
  });
});
