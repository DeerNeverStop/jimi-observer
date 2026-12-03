using System;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Effects;

namespace CodexObserver
{
    // CSS timing curves permit control points above 1, unlike WPF KeySpline.
    internal sealed class CssCurve : EasingFunctionBase
    {
        private readonly double x1, y1, x2, y2;
        internal CssCurve(double x1, double y1, double x2, double y2)
        {
            this.x1 = x1; this.y1 = y1; this.x2 = x2; this.y2 = y2;
            EasingMode = EasingMode.EaseIn;
        }
        protected override Freezable CreateInstanceCore() { return new CssCurve(x1, y1, x2, y2); }
        private static double Bezier(double a, double b, double t)
        {
            double u = 1 - t;
            return 3 * u * u * t * a + 3 * u * t * t * b + t * t * t;
        }
        protected override double EaseInCore(double fraction)
        {
            if (fraction <= 0 || fraction >= 1) return fraction;
            double lo = 0, hi = 1;
            for (int i = 0; i < 17; i++)
            {
                double mid = (lo + hi) / 2;
                if (Bezier(x1, x2, mid) < fraction) lo = mid; else hi = mid;
            }
            return Bezier(y1, y2, (lo + hi) / 2);
        }
    }

    // Rotate the drawing while keeping its two cropped source edges on or
    // beyond the viewport. The visible edge is fixed even between keyframes.
    internal sealed class AnchoredTurn : Animatable
    {
        private readonly double width, height;
        internal readonly MatrixTransform Transform = new MatrixTransform();
        internal static readonly DependencyProperty AngleProperty = DependencyProperty.Register(
            "Angle", typeof(double), typeof(AnchoredTurn), new PropertyMetadata(0.0, ApplyAngle));

        internal AnchoredTurn(double width, double height) { this.width = width; this.height = height; }
        protected override Freezable CreateInstanceCore() { return new AnchoredTurn(width, height); }

        private static void ApplyAngle(DependencyObject sender, DependencyPropertyChangedEventArgs e)
        {
            var turn = (AnchoredTurn)sender;
            var m = Matrix.Identity;
            m.RotateAt((double)e.NewValue, turn.width, turn.height);
            // The other end of each edge can swing inward from the pivot.
            m.Translate(Math.Max(0, -turn.height * m.M12), Math.Max(0, turn.width * m.M12));
            turn.Transform.Matrix = m;
        }
    }

    public sealed class SpriteMotion
    {
        private static readonly CssCurve easeOut = new CssCurve(0, 0, .58, 1);
        private static readonly CssCurve spring = new CssCurve(.34, 1.56, .64, 1);
        private static readonly CssCurve easeInOut = new CssCurve(.42, 0, .58, 1);
        private readonly ScaleTransform press, poke;
        private readonly AnchoredTurn turn;
        private readonly ScaleTransform lift, ambientScale;
        private readonly ScaleTransform mirror;
        private readonly DropShadowEffect shadow;
        private string ambientMode;
        private static readonly Random random = new Random();
        private static readonly CssCurve particleEase = new CssCurve(.22, 1, .36, 1);

        public SpriteMotion(FrameworkElement sprite, UIElement viewport)
        {
            double w = sprite.Width, h = sprite.Height;
            poke = new ScaleTransform(1, 1, w, h);
            turn = new AnchoredTurn(w, h);
            lift = new ScaleTransform(1, 1, w, h);
            press = new ScaleTransform(1, 1, w, h);
            ambientScale = new ScaleTransform(1, 1, w, h);
            var transforms = new TransformGroup();
            transforms.Children.Add(turn.Transform);
            transforms.Children.Add(poke);
            transforms.Children.Add(lift);
            transforms.Children.Add(press);
            transforms.Children.Add(ambientScale);
            mirror=new ScaleTransform(1,1,w/2,h/2);
            transforms.Children.Add(mirror);
            // Allow the hair and its shadow to swing into available space.
            // The right (left when mirrored) and lower crop lines stay put.
            viewport.Clip = new RectangleGeometry(new Rect(-w, -h, 2*w, 2*h)) { Transform = mirror };
            sprite.RenderTransform = transforms;
            shadow=new DropShadowEffect { Direction=270, ShadowDepth=4, BlurRadius=12, Opacity=.28,
                Color=Color.FromRgb(15,13,38) };
            sprite.Effect=shadow;
        }
        public void Orient(bool left)
        {
            mirror.ScaleX=left ? -1 : 1;
        }
        public void Hover(bool active, bool full)
        {
            var color=active ? Color.FromRgb(109,40,217) : Color.FromRgb(15,13,38);
            if (!full)
            {
                shadow.BeginAnimation(DropShadowEffect.ColorProperty, null);
                shadow.BeginAnimation(DropShadowEffect.ShadowDepthProperty, null);
                shadow.BeginAnimation(DropShadowEffect.BlurRadiusProperty, null);
                shadow.BeginAnimation(DropShadowEffect.OpacityProperty, null);
                shadow.Color = color;
                shadow.ShadowDepth = active ? 6 : 4;
                shadow.BlurRadius = active ? 16 : 12;
                shadow.Opacity = active ? .34 : .28;
                return;
            }
            var tint=new ColorAnimation(shadow.Color,color,TimeSpan.FromMilliseconds(200)) { FillBehavior = active ? FillBehavior.HoldEnd : FillBehavior.Stop };
            if (!active) shadow.Color = color;
            shadow.BeginAnimation(DropShadowEffect.ColorProperty,tint);
            To(shadow,DropShadowEffect.ShadowDepthProperty,active ? 6 : 4,200,easeOut,active);
            To(shadow,DropShadowEffect.BlurRadiusProperty,active ? 16 : 12,200,easeOut,active);
            To(shadow,DropShadowEffect.OpacityProperty,active ? .34 : .28,200,easeOut,active);
        }

        private static void To(Animatable target, DependencyProperty property, double value, int ms, CssCurve curve, bool hold)
        {
            var animation = new DoubleAnimation((double)target.GetValue(property), value, TimeSpan.FromMilliseconds(ms));
            animation.EasingFunction = curve;
            animation.FillBehavior = hold ? FillBehavior.HoldEnd : FillBehavior.Stop;
            target.BeginAnimation(property, animation);
        }

        private static void Poke(Animatable target, DependencyProperty property, double start, double middle, double end)
        {
            var animation = new DoubleAnimationUsingKeyFrames { FillBehavior = FillBehavior.Stop };
            animation.KeyFrames.Add(new DiscreteDoubleKeyFrame(start, KeyTime.FromTimeSpan(TimeSpan.Zero)));
            animation.KeyFrames.Add(new EasingDoubleKeyFrame(middle, KeyTime.FromTimeSpan(TimeSpan.FromMilliseconds(171)), easeOut));
            animation.KeyFrames.Add(new EasingDoubleKeyFrame(end, KeyTime.FromTimeSpan(TimeSpan.FromMilliseconds(380)), easeOut));
            target.BeginAnimation(property, animation);
        }

        private static void Grin(Animatable target, DependencyProperty property, double start, double middle)
        {
            var animation = new DoubleAnimationUsingKeyFrames { FillBehavior = FillBehavior.Stop, RepeatBehavior = new RepeatBehavior(4) };
            animation.KeyFrames.Add(new DiscreteDoubleKeyFrame(start, KeyTime.FromTimeSpan(TimeSpan.Zero)));
            animation.KeyFrames.Add(new EasingDoubleKeyFrame(middle, KeyTime.FromTimeSpan(TimeSpan.FromMilliseconds(275)), easeInOut));
            animation.KeyFrames.Add(new EasingDoubleKeyFrame(start, KeyTime.FromTimeSpan(TimeSpan.FromMilliseconds(550)), easeInOut));
            target.BeginAnimation(property, animation);
        }

        public void Press()
        {
            Ambient("");
            // A new press can arrive halfway through the spring or the previous poke.
            To(poke, ScaleTransform.ScaleXProperty, 1, 70, easeOut, false);
            To(poke, ScaleTransform.ScaleYProperty, 1, 70, easeOut, false);
            To(turn, AnchoredTurn.AngleProperty, 0, 70, easeOut, false);
            To(lift, ScaleTransform.ScaleYProperty, 1, 70, easeOut, false);
            To(press, ScaleTransform.ScaleXProperty, 1.06, 70, easeOut, true);
            To(press, ScaleTransform.ScaleYProperty, .87, 70, easeOut, true);
        }

        public void Release(bool combo)
        {
            To(press, ScaleTransform.ScaleXProperty, 1, 240, spring, false);
            To(press, ScaleTransform.ScaleYProperty, 1, 240, spring, false);
            if (combo)
            {
                Grin(turn, AnchoredTurn.AngleProperty, -1, 1.5);
                Grin(lift, ScaleTransform.ScaleYProperty, 1, 1 + 3 / lift.CenterY);
            }
            else
            {
                Poke(poke, ScaleTransform.ScaleXProperty, 1.04, .97, 1);
                Poke(poke, ScaleTransform.ScaleYProperty, .94, 1.04, 1);
                Poke(turn, AnchoredTurn.AngleProperty, -2, 2, 0);
            }
        }

        public void Reset()
        {
            Ambient("");
            poke.BeginAnimation(ScaleTransform.ScaleXProperty, null);
            poke.BeginAnimation(ScaleTransform.ScaleYProperty, null);
            turn.BeginAnimation(AnchoredTurn.AngleProperty, null);
            lift.BeginAnimation(ScaleTransform.ScaleYProperty, null);
            press.BeginAnimation(ScaleTransform.ScaleXProperty, null);
            press.BeginAnimation(ScaleTransform.ScaleYProperty, null);
        }

        private static DoubleAnimationUsingKeyFrames Frames(double[] values, int[] times, CssCurve curve)
        {
            var animation = new DoubleAnimationUsingKeyFrames { FillBehavior = FillBehavior.Stop };
            for (int i = 0; i < times.Length; i++)
                animation.KeyFrames.Add(new EasingDoubleKeyFrame(values[i], KeyTime.FromTimeSpan(TimeSpan.FromMilliseconds(times[i])), curve));
            return animation;
        }
        private static void Loop(Animatable target, DependencyProperty prop, double[] values, int[] times, int fps)
        {
            var animation = Frames(values, times, easeInOut);
            animation.RepeatBehavior = RepeatBehavior.Forever;
            Timeline.SetDesiredFrameRate(animation, fps);
            target.BeginAnimation(prop, animation);
        }
        public void Ambient(string mode)
        {
            if (ambientMode == mode) return;
            ambientMode = mode;
            ambientScale.BeginAnimation(ScaleTransform.ScaleXProperty, null);
            ambientScale.BeginAnimation(ScaleTransform.ScaleYProperty, null);
            if (mode == "idle")
                Loop(ambientScale, ScaleTransform.ScaleYProperty, new double[]{1,1 + 2.5 / ambientScale.CenterY,1}, new int[]{0,2200,4400}, 12);
            if (mode == "working") {
                int[] times = {0,238,476,680};
                Loop(ambientScale, ScaleTransform.ScaleXProperty, new double[]{1,1.02,.99,1}, times, 20);
                Loop(ambientScale, ScaleTransform.ScaleYProperty, new double[]{1,.98 - 1 / ambientScale.CenterY,1.02 + 2 / ambientScale.CenterY,1}, times, 20);
            }
        }
        public static void Burst(Canvas canvas, Point at, bool combo)
        {
            string[] glyphs = combo ? new string[]{"✦","♥","✨","♪","★"} : new string[]{"><","✦","♥"};
            string[] colors = {"#a78bfa","#f472b6","#60a5fa","#fbbf24"};
            int[] times = {0,184,920};
            for (int i=0; i<(combo?6:3); i++) {
                var label = new TextBlock {
                    Text=glyphs[random.Next(glyphs.Length)], FontFamily=new FontFamily("Segoe UI Symbol"),
                    FontWeight=FontWeights.Bold, FontSize=14, IsHitTestVisible=false,
                    Foreground=new SolidColorBrush((Color)ColorConverter.ConvertFromString(colors[random.Next(colors.Length)])),
                    RenderTransformOrigin=new Point(.5,.5)
                };
                var scale=new ScaleTransform(); var rise=new TranslateTransform(); var group=new TransformGroup();
                group.Children.Add(scale); group.Children.Add(rise); label.RenderTransform=group;
                Canvas.SetLeft(label,at.X-7+random.NextDouble()*44-22);
                Canvas.SetTop(label,at.Y-12+random.NextDouble()*20-10);
                canvas.Children.Add(label);
                var opacity=Frames(new double[]{0,1,0},times,particleEase);
                opacity.Completed+=delegate { canvas.Children.Remove(label); };
                label.BeginAnimation(UIElement.OpacityProperty,opacity);
                scale.BeginAnimation(ScaleTransform.ScaleXProperty,Frames(new double[]{.6,1.12,.88},times,particleEase));
                scale.BeginAnimation(ScaleTransform.ScaleYProperty,Frames(new double[]{.6,1.12,.88},times,particleEase));
                rise.BeginAnimation(TranslateTransform.YProperty,Frames(new double[]{0,-10,-48},times,particleEase));
            }
        }
        public static void Bubble(FrameworkElement bubble, FrameworkElement text, bool opening, bool full)
        {
            bubble.BeginAnimation(UIElement.OpacityProperty,null);
            text.BeginAnimation(UIElement.OpacityProperty,null);
            bubble.RenderTransform=Transform.Identity;
            if (!full) return;
            var fade=new DoubleAnimation(0,1,TimeSpan.FromMilliseconds(opening ? 200 : 120)) { FillBehavior=FillBehavior.Stop };
            if (!opening) { text.BeginAnimation(UIElement.OpacityProperty,fade); return; }
            bubble.BeginAnimation(UIElement.OpacityProperty,fade);
            var scale=new ScaleTransform(); var slide=new TranslateTransform(); var group=new TransformGroup();
            group.Children.Add(scale); group.Children.Add(slide); bubble.RenderTransform=group;
            int[] times={0,220}; var curve=new CssCurve(.34,1.4,.64,1);
            scale.BeginAnimation(ScaleTransform.ScaleXProperty,Frames(new double[]{.92,1},times,curve));
            scale.BeginAnimation(ScaleTransform.ScaleYProperty,Frames(new double[]{.92,1},times,curve));
            double offset=bubble.RenderTransformOrigin.Y<.5 ? -8 : 8;
            slide.BeginAnimation(TranslateTransform.YProperty,Frames(new double[]{offset,0},times,curve));
        }
    }
}
