import { Pressable, View } from 'react-native';
import Animated, { useReducedMotion } from 'react-native-reanimated';

import { EASE_OUT } from '@/components/ui/motion';
import { cn, FOCUS_RING, HOVER } from '@/components/ui/styles';

interface ToggleProps {
  label: string;
  isOn: boolean;
  onChange: (isOn: boolean) => void;
  disabled?: boolean;
}

/** Its thumb stretches towards where it will go while it is held. */
export function Toggle({ label, isOn, onChange, disabled = false }: ToggleProps) {
  const isMotionReduced = useReducedMotion();

  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="switch"
      // Unlike `accessibilityState`, the web knows this too.
      aria-checked={isOn}
      disabled={disabled}
      hitSlop={10}
      onPress={() => onChange(!isOn)}
      className={cn('rounded-full disabled:opacity-40', FOCUS_RING)}>
      {({ pressed }) => {
        const width = pressed ? 24 : 20;
        return (
          <View
            className={cn('h-6 w-[42px] rounded-full', isOn ? 'bg-primary' : 'bg-border-strong', HOVER)}>
            <Animated.View
              style={[
                { position: 'absolute', top: 2, left: 2, height: 20, width },
                { transform: [{ translateX: isOn ? 38 - width : 0 }] },
                !isMotionReduced && {
                  transitionProperty: ['transform', 'width'],
                  transitionDuration: '240ms',
                  transitionTimingFunction: EASE_OUT,
                },
              ]}>
              <View
                className={cn('flex-1 rounded-full', isOn ? 'bg-primary-foreground' : 'bg-card')}
              />
            </Animated.View>
          </View>
        );
      }}
    </Pressable>
  );
}
